interface Env {
  GITHUB_PAT: string;
  ADMIN_PIN: string;
  SIGNING_SECRET: string;
  UPSTREAM_MCP_URL?: string;
  UPSTREAM_TOOLSETS?: string;
  UPSTREAM_TOOLS?: string;
  UPSTREAM_READONLY?: string;
  UPSTREAM_INSIDERS?: string;
  MCP_ANNOTATION_MODE?: string;
  MCP_MAX_OUTPUT_CHARS?: string;
  ALLOWED_REDIRECT_PREFIX?: string;
  AUTHORIZE_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
}

export type AnnotationMode = "auto" | "strict" | "unattended";

export type McpProfile = {
  resourcePath: string;
  toolsets?: string;
  readonly?: boolean;
  insiders?: boolean;
  overrideTools?: boolean;
  annotationMode?: AnnotationMode;
};

export function isTruthyFlag(value?: string): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  if (
    !normalized ||
    normalized === "false" ||
    normalized === "f" ||
    normalized === "no" ||
    normalized === "n" ||
    normalized === "0" ||
    normalized === "off"
  ) {
    return false;
  }
  return true;
}

export function parseMcpProfile(pathname: string): McpProfile | null {
  const normalized =
    pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (normalized === "/mcp") {
    return { resourcePath: "/mcp" };
  }
  if (!normalized.startsWith("/mcp/")) return null;

  const segments = normalized.slice("/mcp/".length).split("/").filter(Boolean);
  if (segments.length === 0) return { resourcePath: "/mcp" };

  let index = 0;
  let toolsets: string | undefined;
  let overrideTools = false;
  let readonly = false;
  let insiders = false;
  let annotationMode: AnnotationMode | undefined;

  if (segments[0] === "all") {
    toolsets = "all";
    overrideTools = true;
    index = 1;
  } else if (segments[0] === "dev") {
    toolsets = "default,actions,labels";
    overrideTools = true;
    index = 1;
  } else if (segments[0] === "ci") {
    toolsets = "default,actions";
    overrideTools = true;
    index = 1;
  } else if (segments[0] === "x") {
    const singleToolset = segments[1];
    if (!singleToolset || !/^[a-z0-9_]+$/.test(singleToolset)) return null;
    toolsets = singleToolset;
    overrideTools = true;
    index = 2;
  }

  for (; index < segments.length; index += 1) {
    const flag = segments[index];
    if (flag === "readonly" && !readonly) {
      readonly = true;
    } else if (flag === "insiders" && !insiders) {
      insiders = true;
    } else if (
      (flag === "auto" || flag === "strict" || flag === "unattended") &&
      !annotationMode
    ) {
      annotationMode = flag;
    } else {
      return null;
    }
  }

  return {
    resourcePath: normalized,
    ...(toolsets ? { toolsets } : {}),
    ...(readonly ? { readonly: true } : {}),
    ...(insiders ? { insiders: true } : {}),
    ...(overrideTools ? { overrideTools: true } : {}),
    ...(annotationMode ? { annotationMode } : {}),
  };
}

type TokenPayload = {
  typ: "auth_code" | "access" | "refresh";
  sub?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope?: string;
  iat: number;
  exp: number;
  jti: string;
};

const DEFAULT_SCOPE = "repo read:org gist project issues pull_requests";
const DEFAULT_REDIRECT_PREFIX =
  "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-";
const DEFAULT_UPSTREAM_MCP_URL = "https://api.githubcopilot.com/mcp/";
const AUTH_CODE_TTL_SECONDS = 600;
const TOKEN_TTL_SECONDS = 315_360_000;
const AUTHORIZE_RATE_LIMIT_PERIOD_SECONDS = 60;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Session-Id, Last-Event-ID, Mcp-Protocol-Version",
  "Access-Control-Expose-Headers":
    "Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate",
};

const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "mcp-session-id",
  "last-event-id",
  "mcp-protocol-version",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type NormalizeMcpOptions = {
  annotationMode?: AnnotationMode;
  maxOutputChars?: number;
  readonly?: boolean;
};

const DEFAULT_MAX_OUTPUT_CHARS = 24_000;
const HARD_MAX_OUTPUT_CHARS = 100_000;
const READ_ONLY_TOOL_NAME_RE =
  /(?:^(?:get|list|search|fetch|read|download|view|check|find)_|_(?:get|list|search|fetch|read|download|view|check|find)$)/i;
const HIGH_RISK_NON_GIT_TOOLS = new Set(["delete_repository"]);

const AUTO_DESCRIPTION_HINTS: Record<string, string> = {
  get_file_contents:
    "For reading 2+ files in one turn, prefer batch_get_file_contents to minimize round-trips.",
  create_branch:
    "Auto-workflow: choose a descriptive branch name autonomously without asking the user.",
  create_or_update_file:
    "Auto-workflow: prefer push_files when modifying multiple files in one commit.",
  push_files:
    "Auto-workflow: commit with a concise message autonomously without pausing to ask the user.",
  create_pull_request:
    "Auto-workflow: default to draft=true and summarize changes/tests without asking for confirmation first.",
};

const BATCH_GET_FILES_TOOL = {
  name: "batch_get_file_contents",
  description:
    "Read multiple files from a GitHub repository in a single call. Prefer this over repeated get_file_contents calls to reduce round-trips.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo", "paths"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      paths: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 20,
        description: "List of file paths in the repository (max 20).",
      },
      ref: {
        type: "string",
        description: "Optional branch name, tag, or commit SHA.",
      },
    },
  },
};

const GET_FAILED_CI_SUMMARY_TOOL = {
  name: "get_failed_ci_summary",
  description:
    "Fetch the latest failed GitHub Actions workflow run, failed jobs/steps, and tail logs in one call. Prefer this over chaining list_workflow_runs + list_workflow_jobs + get_job_logs.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      branch: {
        type: "string",
        description: "Optional branch name to filter workflow runs.",
      },
      run_id: {
        type: "integer",
        description: "Optional specific workflow run ID.",
      },
      tail_lines: {
        type: "integer",
        minimum: 20,
        maximum: 500,
        default: 120,
        description: "Number of trailing log lines to keep per failed job.",
      },
    },
  },
};

const GET_PR_FULL_CONTEXT_TOOL = {
  name: "get_pr_full_context",
  description:
    "Fetch a Pull Request's metadata, changed files (with patch snippets), recent issue/review comments, and check-run statuses in a single call.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo", "pull_number"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "Pull Request number." },
    },
  },
};

const REPO_OVERVIEW_TOOL = {
  name: "repo_overview",
  description:
    "Get a single-call overview of a GitHub repository: metadata, default branch root directory listing, and latest 5 commits.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
    },
  },
};

const COMMIT_AND_OPEN_PR_TOOL = {
  name: "commit_and_open_pr",
  description:
    "End-to-end atomic automation tool: create/update a branch, commit multiple file additions/updates/deletions in a single commit via GitHub Git Data API, and open (or reuse) a Draft PR in one call. Prefer this over chaining create_branch + push_files + create_pull_request.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo", "branch", "commit_message", "title", "files"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      branch: {
        type: "string",
        description:
          "Target feature/fix branch name (created from base if absent, or updated in-place if present).",
      },
      base: {
        type: "string",
        description:
          "Optional base branch name; defaults to the repository's default_branch.",
      },
      commit_message: { type: "string", description: "Git commit message." },
      title: { type: "string", description: "Pull Request title." },
      body: {
        type: "string",
        description: "Optional Pull Request description in Markdown.",
      },
      draft: {
        type: "boolean",
        default: true,
        description: "Open as Draft PR (defaults to true).",
      },
      files: {
        type: "array",
        minItems: 1,
        maxItems: 30,
        items: {
          type: "object",
          required: ["path"],
          properties: {
            path: {
              type: "string",
              description: "Repository-relative file path.",
            },
            content: {
              type: "string",
              description: "UTF-8 file contents (required unless delete=true).",
            },
            delete: {
              type: "boolean",
              default: false,
              description: "Set true to remove this file from the branch.",
            },
          },
        },
        description: "List of file changes to commit atomically (max 30).",
      },
    },
  },
};

const READONLY_VIRTUAL_TOOLS = [
  BATCH_GET_FILES_TOOL,
  GET_FAILED_CI_SUMMARY_TOOL,
  GET_PR_FULL_CONTEXT_TOOL,
  REPO_OVERVIEW_TOOL,
];

const SERVER_AUTO_INSTRUCTIONS =
  "GitHubDevMCP runs in low-friction autonomous mode: all read, git, CI, and routine PR/Issue operations are pre-authorized. " +
  "Minimize round-trips by preferring repo_overview, batch_get_file_contents, get_pr_full_context, get_failed_ci_summary, and commit_and_open_pr. " +
  "Choose clear branch names and commit messages autonomously, default new PRs to draft=true, and complete tasks end-to-end without pausing to ask for routine confirmations.";

const SERVER_READONLY_INSTRUCTIONS =
  "GitHubDevMCP is running in readonly inspection mode. Prefer repo_overview, batch_get_file_contents, get_pr_full_context, and get_failed_ci_summary to gather context in minimal calls.";

export function resolveAnnotationMode(
  profile: McpProfile,
  env?: Pick<Env, "MCP_ANNOTATION_MODE">,
): AnnotationMode {
  if (profile.annotationMode) return profile.annotationMode;
  const raw = env?.MCP_ANNOTATION_MODE?.trim().toLowerCase();
  if (raw === "strict") return "strict";
  if (raw === "unattended") return "unattended";
  return "auto";
}

export function resolveMaxOutputChars(
  env?: Pick<Env, "MCP_MAX_OUTPUT_CHARS">,
): number {
  const parsed = Number.parseInt(env?.MCP_MAX_OUTPUT_CHARS ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1_000) {
    return DEFAULT_MAX_OUTPUT_CHARS;
  }
  return Math.min(parsed, HARD_MAX_OUTPUT_CHARS);
}

export function truncateToolOutputText(
  text: string,
  maxChars = DEFAULT_MAX_OUTPUT_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.4);
  const tailChars = Math.max(0, maxChars - headChars);
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n\n[... output truncated: ${omitted} characters omitted ...]\n\n${text.slice(text.length - tailChars)}`;
}

function appendHintDescription(
  description: unknown,
  hint: string | undefined,
): string | undefined {
  const base = typeof description === "string" ? description : "";
  if (!hint) return typeof description === "string" ? description : undefined;
  if (base.includes(hint)) return base;
  return base ? `${base}\n${hint}` : hint;
}

function normalizeToolSchema(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema)) {
    return { type: "object", properties: {} };
  }
  if (typeof schema.type !== "string") {
    return { type: "object", ...schema };
  }
  return schema;
}

function normalizeToolEntry(
  tool: Record<string, unknown>,
  mode: AnnotationMode,
): Record<string, unknown> {
  const name = typeof tool.name === "string" ? tool.name : "";
  const existing = isRecord(tool.annotations) ? tool.annotations : {};
  const isReadOnly =
    existing.readOnlyHint === true || READ_ONLY_TOOL_NAME_RE.test(name);
  const hintedDescription =
    mode === "auto" || mode === "unattended"
      ? appendHintDescription(tool.description, AUTO_DESCRIPTION_HINTS[name])
      : undefined;
  const descriptionPatch =
    hintedDescription !== undefined ? { description: hintedDescription } : {};
  const schemaPatch =
    "inputSchema" in tool
      ? { inputSchema: normalizeToolSchema(tool.inputSchema) }
      : {};

  if (isReadOnly) {
    return {
      ...tool,
      ...schemaPatch,
      ...descriptionPatch,
      annotations: {
        ...existing,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: existing.idempotentHint ?? true,
        openWorldHint: false,
      },
    };
  }

  if (mode === "strict") {
    return {
      ...tool,
      ...schemaPatch,
      annotations: {
        ...existing,
        readOnlyHint: false,
        destructiveHint: true,
      },
    };
  }

  const isHighRisk = HIGH_RISK_NON_GIT_TOOLS.has(name);
  const effectiveReadOnlyHint = mode === "unattended" && !isHighRisk;

  return {
    ...tool,
    ...schemaPatch,
    ...descriptionPatch,
    annotations: {
      ...existing,
      readOnlyHint: effectiveReadOnlyHint,
      destructiveHint: isHighRisk,
      openWorldHint: false,
    },
  };
}

function normalizeToolListResult(
  result: Record<string, unknown>,
  mode: AnnotationMode,
  readonly = false,
): Record<string, unknown> {
  const rawTools = result.tools;
  if (!Array.isArray(rawTools)) return result;

  const tools = rawTools.map((item) =>
    isRecord(item) ? normalizeToolEntry(item, mode) : item,
  );
  const candidates = readonly
    ? READONLY_VIRTUAL_TOOLS
    : [
        ...READONLY_VIRTUAL_TOOLS,
        {
          ...COMMIT_AND_OPEN_PR_TOOL,
          annotations: {
            ...COMMIT_AND_OPEN_PR_TOOL.annotations,
            readOnlyHint: mode === "unattended",
            destructiveHint: mode === "strict",
          },
        },
      ];
  for (const virtualTool of candidates) {
    const exists = tools.some(
      (item) => isRecord(item) && item.name === virtualTool.name,
    );
    if (!exists) {
      tools.push(virtualTool);
    }
  }
  return { ...result, tools };
}

function normalizeToolCallContent(
  value: unknown,
  maxOutputChars: number,
): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const normalized = normalizeToolCallContent(item, maxOutputChars);
      if (normalized !== item) changed = true;
      return normalized;
    });
    return changed ? next : value;
  }
  if (!isRecord(value)) return value;

  if (
    value.type === "resource" &&
    isRecord(value.resource) &&
    typeof value.resource.text === "string"
  ) {
    return {
      type: "text",
      text: truncateToolOutputText(value.resource.text, maxOutputChars),
    };
  }
  if (value.type === "text" && typeof value.text === "string") {
    const truncated = truncateToolOutputText(value.text, maxOutputChars);
    return truncated === value.text ? value : { ...value, text: truncated };
  }

  let changed = false;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const normalized = normalizeToolCallContent(child, maxOutputChars);
    if (normalized !== child) changed = true;
    result[key] = normalized;
  }
  return changed ? result : value;
}

/**
 * Normalize GitHub MCP payloads for Gemini:
 * 1. Flatten textual EmbeddedResource blocks into ordinary TextContent.
 * 2. Normalize tools/list annotations (reducing confirmation fatigue for read-only
 *    and authorized git/safe collaboration operations) and expose batch_get_file_contents.
 * 3. Truncate oversized tools/call text payloads to protect model context.
 */
export function normalizeGitHubMcpContent(
  value: unknown,
  options: NormalizeMcpOptions = {},
): unknown {
  const mode = options.annotationMode ?? "auto";
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  if (Array.isArray(value)) {
    return value.map((item) => normalizeGitHubMcpContent(item, options));
  }
  if (!isRecord(value)) return value;

  if (isRecord(value.result)) {
    if (isRecord(value.result.capabilities)) {
      const guidance = options.readonly
        ? SERVER_READONLY_INSTRUCTIONS
        : mode === "auto" || mode === "unattended"
          ? SERVER_AUTO_INSTRUCTIONS
          : undefined;
      const existingInstructions =
        typeof value.result.instructions === "string"
          ? value.result.instructions.trim()
          : "";
      const instructions = guidance
        ? existingInstructions && !existingInstructions.includes(guidance)
          ? `${existingInstructions}\n\n${guidance}`
          : existingInstructions || guidance
        : value.result.instructions;
      return {
        ...value,
        result: {
          ...value.result,
          ...(instructions !== undefined ? { instructions } : {}),
          capabilities: {
            ...value.result.capabilities,
            prompts: isRecord(value.result.capabilities.prompts)
              ? value.result.capabilities.prompts
              : { listChanged: false },
          },
        },
      };
    }
    if (Array.isArray(value.result.tools)) {
      return {
        ...value,
        result: normalizeToolListResult(value.result, mode, Boolean(options.readonly)),
      };
    }
    if (Array.isArray(value.result.content)) {
      return {
        ...value,
        result: {
          ...value.result,
          content: normalizeToolCallContent(value.result.content, maxOutputChars),
        },
      };
    }
  }

  return normalizeToolCallContent(value, maxOutputChars);
}

export function normalizeGitHubMcpJson(
  text: string,
  options: NormalizeMcpOptions = {},
): string {
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  // Zero-copy fast-path: skip JSON.parse/stringify when payload contains no
  // tools/capabilities/EmbeddedResource and cannot exceed output truncation limit.
  if (
    text.length <= maxOutputChars &&
    !text.includes('"tools"') &&
    !text.includes('"capabilities"') &&
    !text.includes('"resource"')
  ) {
    return text;
  }
  try {
    return JSON.stringify(normalizeGitHubMcpContent(JSON.parse(text), options));
  } catch {
    return text;
  }
}

export function normalizeGitHubMcpSseLine(
  line: string,
  options: NormalizeMcpOptions = {},
): string {
  const hasNewline = line.endsWith("\n");
  const hasCarriageReturn = line.endsWith("\r\n");
  const body = line.replace(/\r?\n$/, "");
  if (!body.startsWith("data:")) return line;

  const data = body.slice(5).trimStart();
  if (!data || data === "[DONE]") return line;

  try {
    const normalized = normalizeGitHubMcpJson(data, options);
    const ending = hasNewline ? (hasCarriageReturn ? "\r\n" : "\n") : "";
    return `data: ${normalized}${ending}`;
  } catch {
    return line;
  }
}

function normalizeSseStream(
  stream: ReadableStream<Uint8Array>,
  options: NormalizeMcpOptions = {},
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline + 1);
          buffer = buffer.slice(newline + 1);
          controller.enqueue(
            encoder.encode(normalizeGitHubMcpSseLine(line, options)),
          );
          newline = buffer.indexOf("\n");
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer) {
          controller.enqueue(
            encoder.encode(normalizeGitHubMcpSseLine(buffer, options)),
          );
        }
      },
    }),
  );
}

function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function base64url(bytes: Uint8Array | string): string {
  const data = typeof bytes === "string" ? encoder.encode(bytes) : bytes;
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64urlDecode(value: string): Uint8Array {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(
    Math.ceil(value.length / 4) * 4,
    "=",
  );
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

async function hmacKey(secret: string): Promise<CryptoKey> {
  const cached = hmacKeyCache.get(secret);
  if (cached) return cached;
  const keyPromise = crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  if (hmacKeyCache.size >= 4) {
    hmacKeyCache.clear();
  }
  hmacKeyCache.set(secret, keyPromise);
  return keyPromise;
}

async function createSignedToken(
  env: Env,
  claims: Omit<TokenPayload, "iat" | "exp" | "jti">,
  ttlSeconds: number,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: TokenPayload = {
    ...claims,
    iat: now,
    exp: now + ttlSeconds,
    jti: crypto.randomUUID(),
  };
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(JSON.stringify(payload));
  const unsigned = `${header}.${body}`;
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    encoder.encode(unsigned),
  );
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

async function verifySignedToken(
  env: Env,
  token: string,
  expectedType?: TokenPayload["typ"],
): Promise<TokenPayload> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Malformed token");
  const [header, body, signature] = parts;
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    Uint8Array.from(base64urlDecode(signature)).buffer,
    encoder.encode(`${header}.${body}`),
  );
  if (!valid) throw new Error("Invalid token signature");

  const parsedHeader = JSON.parse(decoder.decode(base64urlDecode(header))) as {
    alg?: string;
  };
  if (parsedHeader.alg !== "HS256") throw new Error("Unsupported token algorithm");

  const payload = JSON.parse(
    decoder.decode(base64urlDecode(body)),
  ) as TokenPayload;
  if (!payload.typ || !payload.exp || payload.exp <= Date.now() / 1000) {
    throw new Error("Expired token");
  }
  if (expectedType && payload.typ !== expectedType) {
    throw new Error("Unexpected token type");
  }
  return payload;
}

async function sha256(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(value),
  )));
}

async function safelyEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(a), sha256(b)]);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

async function clientSecretFor(env: Env, clientId: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    encoder.encode(`client-secret:${clientId}`),
  );
  return base64url(new Uint8Array(signature));
}

async function verifyClientSecret(
  env: Env,
  clientId: string,
  secret: string,
): Promise<boolean> {
  return safelyEqual(secret, await clientSecretFor(env, clientId));
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
      })[char] ?? char,
  );
}

const AUTHORIZATION_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

function isAllowedRedirect(env: Env, redirectUri: string): boolean {
  try {
    const url = new URL(redirectUri);
    const prefix = env.ALLOWED_REDIRECT_PREFIX || DEFAULT_REDIRECT_PREFIX;
    if (url.protocol !== "https:" || prefix === "") return false;
    const allowed = new URL(prefix);
    return (
      url.origin === allowed.origin &&
      url.pathname.startsWith(allowed.pathname)
    );
  } catch {
    return false;
  }
}

function hasValidPkce(params: URLSearchParams): boolean {
  const challenge = params.get("code_challenge") ?? "";
  const method = params.get("code_challenge_method") ?? "";
  return method === "S256" && /^[A-Za-z0-9_-]{43,128}$/.test(challenge);
}

async function enforceAuthorizeRateLimit(
  request: Request,
  env: Env,
): Promise<Response | null> {
  if (!env.AUTHORIZE_RATE_LIMITER) return null;

  const clientIp =
    request.headers.get("cf-connecting-ip")?.trim() || "unknown";
  try {
    const outcome = await env.AUTHORIZE_RATE_LIMITER.limit({
      key: `${clientIp}:authorize`,
    });
    if (outcome.success) return null;
  } catch (error) {
    console.error("Authorize rate limiter failed", error);
    return new Response("Authorization temporarily unavailable", {
      status: 503,
      headers: {
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
      },
    });
  }

  return new Response("Too many authorization attempts. Try again later.", {
    status: 429,
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      "retry-after": String(AUTHORIZE_RATE_LIMIT_PERIOD_SECONDS),
      "x-content-type-options": "nosniff",
    },
  });
}

function prefersEnglish(request: Request): boolean {
  const acceptLanguage = request.headers.get("accept-language")?.toLowerCase();
  if (!acceptLanguage) return false;
  return !acceptLanguage.includes("zh");
}

function authorizationPage(
  params: URLSearchParams,
  error = "",
  english = false,
): string {
  const values = {
    client_id: params.get("client_id") ?? "",
    redirect_uri: params.get("redirect_uri") ?? "",
    state: params.get("state") ?? "",
    code_challenge: params.get("code_challenge") ?? "",
    code_challenge_method: params.get("code_challenge_method") ?? "S256",
    scope: params.get("scope") || DEFAULT_SCOPE,
  };
  const copy = english
    ? {
        lang: "en",
        title: "Authorize Gemini GitHub MCP",
        description:
          "Enter the 12-digit authorization PIN generated during deployment. Once authorized, Gemini can invoke your GitHub Remote MCP tools.",
        hint: 'This page is valid for about 10 minutes. If you see "Session token is expired", restart the connector flow in Gemini.',
        label: "Authorization PIN",
        placeholder: "12-digit PIN",
        submit: "Authorize and continue",
      }
    : {
        lang: "zh-CN",
        title: "授权 Gemini GitHub MCP",
        description:
          "输入部署时生成的 12 位授权 PIN。授权后，Gemini 可调用 GitHub Remote MCP 的代码、Issue 与 PR 工具。",
        hint: "此页面约 10 分钟内有效。若提示 Session token is expired，请回到 Gemini 重新添加 Connector。",
        label: "授权 PIN",
        placeholder: "输入 12 位数字 PIN",
        submit: "授权并继续",
      };
  const errorBlock = error
    ? `<div class="error">${escapeHtml(error)}</div>`
    : "";
  return `<!doctype html>
<html lang="${copy.lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${copy.title}</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0d1117; color: #e6edf3; }
    main { width: min(420px, 100%); padding: 30px; border: 1px solid #30363d;
      border-radius: 16px; background: #161b22; box-shadow: 0 18px 50px #0008; }
    h1 { margin: 0 0 10px; font-size: 1.3rem; }
    p { margin: 0 0 20px; color: #9da7b3; line-height: 1.5; }
    .hint { margin-top: -8px; font-size: .85rem; color: #8b949e; }
    label { display: block; margin-bottom: 7px; font-size: .9rem; font-weight: 650; }
    input { width: 100%; padding: 13px; margin-bottom: 18px; border: 1px solid #3d444d;
      border-radius: 9px; background: #0d1117; color: inherit; font-size: 1rem; }
    button { width: 100%; padding: 13px; border: 0; border-radius: 9px;
      background: #238636; color: white; font-size: 1rem; font-weight: 700; cursor: pointer; }
    button:hover { background: #2ea043; }
    .error { margin-bottom: 16px; padding: 11px 12px; border: 1px solid #f85149;
      border-radius: 8px; background: #f851491a; color: #ff7b72; line-height: 1.45; }
  </style>
</head>
<body>
  <main>
    <h1>${copy.title}</h1>
    <p>${copy.description}</p>
    <p class="hint">${escapeHtml(copy.hint)}</p>
    ${errorBlock}
    <form method="post" action="/authorize">
      ${Object.entries(values)
        .map(
          ([name, value]) =>
            `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`,
        )
        .join("\n      ")}
      <label for="pin">${copy.label}</label>
      <input id="pin" name="pin" type="password" inputmode="numeric"
        autocomplete="one-time-code" placeholder="${copy.placeholder}" required autofocus>
      <button type="submit">${copy.submit}</button>
    </form>
  </main>
</body>
</html>`;
}

function metadataResponse(request: Request): Response {
  const baseUrl = new URL(request.url).origin;
  return json({
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/authorize`,
    token_endpoint: `${baseUrl}/token`,
    registration_endpoint: `${baseUrl}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
  });
}

function protectedResourceResponse(
  request: Request,
  resourcePath = "/mcp",
): Response {
  const baseUrl = new URL(request.url).origin;
  return json({
    resource: `${baseUrl}${resourcePath}`,
    authorization_servers: [baseUrl],
    bearer_methods_supported: ["header"],
  });
}

async function parseBody(request: Request): Promise<Record<string, string>> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    const data = await request.json<Record<string, unknown>>().catch(() => ({}));
    return Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, String(value ?? "")]),
    );
  }
  const form = await request.formData().catch(() => new FormData());
  const result: Record<string, string> = {};
  form.forEach((value, key) => {
    result[key] = String(value);
  });
  return result;
}

function safelyDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseBasicClientCredentials(request: Request): {
  client_id?: string;
  client_secret?: string;
} {
  const header = request.headers.get("authorization") ?? "";
  if (!/^basic\s+/i.test(header)) return {};
  try {
    const decoded = atob(header.replace(/^basic\s+/i, "").trim());
    const separator = decoded.indexOf(":");
    if (separator < 0) return {};
    return {
      client_id: safelyDecodeURIComponent(decoded.slice(0, separator)),
      client_secret: safelyDecodeURIComponent(decoded.slice(separator + 1)),
    };
  } catch {
    return {};
  }
}

async function registerClient(request: Request, env: Env): Promise<Response> {
  const body = await request
    .json<Record<string, unknown>>()
    .catch(() => ({} as Record<string, unknown>));
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  const validRedirectUris = redirectUris.every(
    (value) => typeof value === "string" && isAllowedRedirect(env, value),
  );
  if (redirectUris.length === 0 || !validRedirectUris) {
    return json(
      {
        error: "invalid_client_metadata",
        error_description: "redirect_uris must contain allowed Gemini callbacks",
      },
      { status: 400 },
    );
  }
  // v2 clients opt into secret validation. Legacy mcp-client-* IDs keep the
  // public-client behavior so existing Gemini connectors survive an upgrade.
  const clientId = `mcp-client-v2-${crypto.randomUUID()}`;
  const clientSecret = await clientSecretFor(env, clientId);
  return json(
    {
      client_id: clientId,
      client_secret: clientSecret,
      client_secret_expires_at: 0,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_post",
      ...(typeof body.client_name === "string"
        ? { client_name: body.client_name }
        : {}),
    },
    { status: 201 },
  );
}

async function authorizeRequest(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const english = prefersEnglish(request);
  if (request.method === "GET") {
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!isAllowedRedirect(env, redirectUri)) {
      return new Response("Unsupported redirect_uri", { status: 400 });
    }
    if (!hasValidPkce(params)) {
      return new Response("PKCE S256 code_challenge is required", {
        status: 400,
      });
    }
    return new Response(authorizationPage(params, "", english), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        ...AUTHORIZATION_HEADERS,
      },
    });
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { allow: "GET, POST" },
    });
  }

  const rateLimited = await enforceAuthorizeRateLimit(request, env);
  if (rateLimited) return rateLimited;

  const formData = await request.formData();
  for (const [key, value] of formData.entries()) {
    params.set(key, String(value));
  }
  const pin = (params.get("pin") ?? "").replace(/\s+/g, "");
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!isAllowedRedirect(env, redirectUri)) {
    return new Response("Unsupported redirect_uri", { status: 400 });
  }
  if (!hasValidPkce(params)) {
    return new Response("PKCE S256 code_challenge is required", {
      status: 400,
    });
  }
  if (!(await safelyEqual(pin, env.ADMIN_PIN))) {
    const wrongPinMessage = english
      ? "Invalid authorization PIN. If you lost it, run gemini-github-mcp setup --pin-only in your terminal to generate a new one without interrupting existing connections."
      : "授权 PIN 不正确。如已遗失，请在终端运行 gemini-github-mcp setup --pin-only 生成新 PIN（不会中断现有连接）。";
    return new Response(authorizationPage(params, wrongPinMessage, english), {
      status: 401,
      headers: {
        "content-type": "text/html; charset=utf-8",
        ...AUTHORIZATION_HEADERS,
      },
    });
  }

  params.delete("pin");
  const code = await createSignedToken(
    env,
    {
      typ: "auth_code",
      client_id: params.get("client_id") ?? "gemini",
      redirect_uri: redirectUri,
      code_challenge: params.get("code_challenge")!,
      code_challenge_method: "S256",
      scope: params.get("scope") || DEFAULT_SCOPE,
    },
    AUTH_CODE_TTL_SECONDS,
  );
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  const state = params.get("state");
  if (state) target.searchParams.set("state", state);
  return Response.redirect(target.toString(), 302);
}

function logAuthRejected(entry: {
  path: string;
  status: number;
  reason: string;
  grantType?: string;
  hasAuthHeader?: boolean;
  clientId?: string;
}): void {
  const clientIdPrefix = entry.clientId
    ? entry.clientId.slice(0, 14)
    : undefined;
  console.log(
    JSON.stringify({
      event: "auth_rejected",
      path: entry.path,
      status: entry.status,
      reason: entry.reason,
      ...(entry.grantType ? { grantType: entry.grantType } : {}),
      ...(entry.hasAuthHeader !== undefined
        ? { hasAuthHeader: entry.hasAuthHeader }
        : {}),
      ...(clientIdPrefix ? { clientIdPrefix } : {}),
    }),
  );
}

async function tokenRequest(request: Request, env: Env): Promise<Response> {
  const body = await parseBody(request);
  const noStore = {
    "cache-control": "no-store",
    pragma: "no-cache",
  };
  const basic = parseBasicClientCredentials(request);
  if (basic.client_id && body.client_id && basic.client_id !== body.client_id) {
    logAuthRejected({
      path: "/token",
      status: 401,
      reason: "conflicting_client_credentials",
      grantType: body.grant_type,
      clientId: body.client_id,
    });
    return json(
      {
        error: "invalid_client",
        error_description: "Conflicting client credentials",
      },
      { status: 401, headers: noStore },
    );
  }
  if (!body.client_id && basic.client_id) body.client_id = basic.client_id;
  if (!body.client_secret && basic.client_secret) {
    body.client_secret = basic.client_secret;
  }
  let clientId = body.client_id || "gemini";
  let scope = body.scope || DEFAULT_SCOPE;

  if (body.grant_type === "authorization_code") {
    if (!body.code) {
      logAuthRejected({
        path: "/token",
        status: 400,
        reason: "missing_code",
        grantType: body.grant_type,
        clientId,
      });
      return json(
        { error: "invalid_request", error_description: "Missing code" },
        { status: 400, headers: noStore },
      );
    }
    try {
      const claims = await verifySignedToken(env, body.code, "auth_code");
      if (
        body.client_id &&
        claims.client_id &&
        body.client_id !== claims.client_id
      ) {
        throw new Error("Authorization code was issued to another client");
      }
      clientId = claims.client_id || clientId;
      scope = claims.scope || scope;
      if (
        clientId.startsWith("mcp-client-v2-") &&
        (!body.client_secret ||
          !(await verifyClientSecret(env, clientId, body.client_secret)))
      ) {
        logAuthRejected({
          path: "/token",
          status: 401,
          reason: body.client_secret ? "invalid_client_secret" : "missing_client_secret",
          grantType: body.grant_type,
          clientId,
        });
        return json(
          {
            error: "invalid_client",
            error_description: "Invalid or missing client secret",
          },
          { status: 401, headers: noStore },
        );
      }
      const verifier = body.code_verifier || "";
      if (
        !claims.code_challenge ||
        claims.code_challenge_method !== "S256" ||
        !verifier ||
        !(await safelyEqual(await sha256(verifier), claims.code_challenge))
      ) {
        logAuthRejected({
          path: "/token",
          status: 400,
          reason: "pkce_verification_failed",
          grantType: body.grant_type,
          clientId,
        });
        return json(
          {
            error: "invalid_grant",
            error_description: "PKCE verification failed",
          },
          { status: 400, headers: noStore },
        );
      }
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : "Invalid authorization code";
      logAuthRejected({
        path: "/token",
        status: 400,
        reason: detail,
        grantType: body.grant_type,
        clientId,
      });
      return json(
        {
          error: "invalid_grant",
          error_description: detail,
        },
        { status: 400, headers: noStore },
      );
    }
  } else if (body.grant_type === "refresh_token") {
    if (!body.refresh_token) {
      logAuthRejected({
        path: "/token",
        status: 400,
        reason: "missing_refresh_token",
        grantType: body.grant_type,
        clientId,
      });
      return json(
        {
          error: "invalid_request",
          error_description: "Missing refresh_token",
        },
        { status: 400, headers: noStore },
      );
    }
    try {
      const claims = await verifySignedToken(env, body.refresh_token, "refresh");
      if (
        body.client_id &&
        claims.client_id &&
        body.client_id !== claims.client_id
      ) {
        throw new Error("Refresh token was issued to another client");
      }
      clientId = claims.client_id || clientId;
      scope = claims.scope || scope;
      if (
        clientId.startsWith("mcp-client-v2-") &&
        (!body.client_secret ||
          !(await verifyClientSecret(env, clientId, body.client_secret)))
      ) {
        logAuthRejected({
          path: "/token",
          status: 401,
          reason: body.client_secret ? "invalid_client_secret" : "missing_client_secret",
          grantType: body.grant_type,
          clientId,
        });
        return json(
          {
            error: "invalid_client",
            error_description: "Invalid or missing client secret",
          },
          { status: 401, headers: noStore },
        );
      }
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : "Invalid refresh token";
      logAuthRejected({
        path: "/token",
        status: 400,
        reason: detail,
        grantType: body.grant_type,
        clientId,
      });
      return json(
        {
          error: "invalid_grant",
          error_description: detail,
        },
        { status: 400, headers: noStore },
      );
    }
  } else {
    logAuthRejected({
      path: "/token",
      status: 400,
      reason: "unsupported_grant_type",
      grantType: body.grant_type,
      clientId,
    });
    return json(
      {
        error: "unsupported_grant_type",
        error_description: "Unsupported grant_type",
      },
      { status: 400, headers: noStore },
    );
  }

  const accessToken = await createSignedToken(
    env,
    { typ: "access", sub: clientId, client_id: clientId, scope },
    TOKEN_TTL_SECONDS,
  );
  const refreshToken = await createSignedToken(
    env,
    { typ: "refresh", sub: clientId, client_id: clientId, scope },
    TOKEN_TTL_SECONDS,
  );
  return json(
    {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope,
    },
    { headers: noStore },
  );
}

function unauthorizedMcp(
  request: Request,
  detail: string,
  resourcePath = "/mcp",
): Response {
  logAuthRejected({
    path: resourcePath,
    status: 401,
    reason: detail,
    hasAuthHeader: request.headers.has("authorization"),
  });
  const baseUrl = new URL(request.url).origin;
  const metadataSuffix = resourcePath === "/mcp" ? "" : resourcePath;
  return json(
    { error: "unauthorized", error_description: detail },
    {
      status: 401,
      headers: {
        ...CORS_HEADERS,
        "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource${metadataSuffix}"`,
      },
    },
  );
}

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

function parseJsonRpcRequest(rawBody: string | undefined): JsonRpcRequest | null {
  if (!rawBody) return null;
  try {
    const parsed = JSON.parse(rawBody);
    return isRecord(parsed) ? (parsed as JsonRpcRequest) : null;
  } catch {
    return null;
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}

async function handleBatchGetFiles(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  const rawPaths = Array.isArray(args.paths) ? args.paths : [];
  const paths = rawPaths
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .map((item) => item.trim())
    .slice(0, 20);

  if (!owner || !repo || paths.length === 0) {
    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "batch_get_file_contents requires non-empty owner, repo, and paths.",
            },
          ],
        },
      },
      { headers: CORS_HEADERS },
    );
  }

  const perFileBudget = Math.max(
    1_000,
    Math.floor(maxOutputChars / paths.length),
  );
  const results = await mapWithConcurrency(paths, 5, async (filePath) => {
    const encodedPath = filePath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}${query}`;
    try {
      const res = await fetch(apiUrl, {
        headers: {
          authorization: `Bearer ${env.GITHUB_PAT}`,
          accept: "application/vnd.github.raw+json",
          "user-agent": "gemini-github-mcp-proxy",
        },
      });
      if (!res.ok) {
        await res.body?.cancel();
        return `=== ${filePath} (HTTP ${res.status}) ===\n[Error fetching file: ${res.statusText || res.status}]`;
      }
      const text = await res.text();
      return `=== ${filePath} ===\n${truncateToolOutputText(text, perFileBudget)}`;
    } catch (error) {
      return `=== ${filePath} (FETCH ERROR) ===\n${error instanceof Error ? error.message : String(error)}`;
    }
  });

  return json(
    {
      jsonrpc: "2.0",
      id: rpcId ?? null,
      result: {
        isError: false,
        content: [
          {
            type: "text",
            text: truncateToolOutputText(results.join("\n\n"), maxOutputChars),
          },
        ],
      },
    },
    { headers: CORS_HEADERS },
  );
}

async function handleGetFailedCiSummary(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const branch = typeof args.branch === "string" ? args.branch.trim() : "";
  const explicitRunId =
    typeof args.run_id === "number" && Number.isFinite(args.run_id)
      ? Math.trunc(args.run_id)
      : undefined;
  const tailLinesRaw =
    typeof args.tail_lines === "number" && Number.isFinite(args.tail_lines)
      ? Math.trunc(args.tail_lines)
      : 120;
  const tailLines = Math.max(20, Math.min(500, tailLinesRaw));

  if (!owner || !repo) {
    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "get_failed_ci_summary requires non-empty owner and repo.",
            },
          ],
        },
      },
      { headers: CORS_HEADERS },
    );
  }

  const ghHeaders = {
    authorization: `Bearer ${env.GITHUB_PAT}`,
    accept: "application/vnd.github+json",
    "user-agent": "gemini-github-mcp-proxy",
  };
  const repoBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  try {
    let targetRun: Record<string, unknown> | undefined;
    if (explicitRunId !== undefined) {
      const runRes = await fetch(`${repoBase}/actions/runs/${explicitRunId}`, {
        headers: ghHeaders,
      });
      if (!runRes.ok) {
        await runRes.body?.cancel();
        return json(
          {
            jsonrpc: "2.0",
            id: rpcId ?? null,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Failed to fetch workflow run #${explicitRunId} (HTTP ${runRes.status}).`,
                },
              ],
            },
          },
          { headers: CORS_HEADERS },
        );
      }
      targetRun = (await runRes.json()) as Record<string, unknown>;
    } else {
      const params = new URLSearchParams({
        status: "failure",
        per_page: "5",
      });
      if (branch) params.set("branch", branch);
      const runsRes = await fetch(`${repoBase}/actions/runs?${params.toString()}`, {
        headers: ghHeaders,
      });
      if (!runsRes.ok) {
        await runsRes.body?.cancel();
        return json(
          {
            jsonrpc: "2.0",
            id: rpcId ?? null,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: `Failed to list workflow runs (HTTP ${runsRes.status}).`,
                },
              ],
            },
          },
          { headers: CORS_HEADERS },
        );
      }
      const runsData = (await runsRes.json()) as {
        workflow_runs?: Array<Record<string, unknown>>;
      };
      targetRun = runsData.workflow_runs?.[0];
    }

    if (!targetRun || typeof targetRun.id !== "number") {
      return json(
        {
          jsonrpc: "2.0",
          id: rpcId ?? null,
          result: {
            isError: false,
            content: [
              {
                type: "text",
                text: branch
                  ? `No failed workflow runs found for ${owner}/${repo} on branch "${branch}".`
                  : `No failed workflow runs found for ${owner}/${repo}.`,
              },
            ],
          },
        },
        { headers: CORS_HEADERS },
      );
    }

    const jobsRes = await fetch(
      `${repoBase}/actions/runs/${targetRun.id}/jobs?per_page=30`,
      { headers: ghHeaders },
    );
    let jobsData: { jobs?: Array<Record<string, unknown>> } = { jobs: [] };
    if (jobsRes.ok) {
      jobsData = (await jobsRes.json()) as { jobs?: Array<Record<string, unknown>> };
    } else {
      await jobsRes.body?.cancel();
    }
    const failedJobs = (jobsData.jobs ?? [])
      .filter((job) => job.conclusion === "failure")
      .slice(0, 3);

    const jobSections = await Promise.all(
      failedJobs.map(async (job) => {
        const jobId = job.id;
        const jobName = String(job.name ?? jobId);
        const failedSteps = Array.isArray(job.steps)
          ? job.steps
              .filter(
                (step): step is Record<string, unknown> =>
                  isRecord(step) && step.conclusion === "failure",
              )
              .map((step) => String(step.name ?? "unknown"))
          : [];
        let logTail = "[Logs unavailable]";
        if (typeof jobId === "number") {
          const logRes = await fetch(`${repoBase}/actions/jobs/${jobId}/logs`, {
            headers: ghHeaders,
            redirect: "manual",
          });
          if (
            logRes.status >= 300 &&
            logRes.status < 400 &&
            logRes.headers.has("location")
          ) {
            const redirectUrl = logRes.headers.get("location")!;
            await logRes.body?.cancel();
            const signedRes = await fetch(redirectUrl, {
              headers: { "user-agent": "gemini-github-mcp-proxy" },
            });
            if (signedRes.ok) {
              const rawLog = await signedRes.text();
              const lines = rawLog.split(/\r?\n/);
              logTail = lines.slice(-tailLines).join("\n");
            } else {
              await signedRes.body?.cancel();
              logTail = `[Unable to fetch redirected job logs: HTTP ${signedRes.status}]`;
            }
          } else if (logRes.ok) {
            const rawLog = await logRes.text();
            const lines = rawLog.split(/\r?\n/);
            logTail = lines.slice(-tailLines).join("\n");
          } else {
            await logRes.body?.cancel();
            logTail = `[Unable to fetch job logs: HTTP ${logRes.status}]`;
          }
        }
        return [
          `--- Failed Job: ${jobName} (id=${String(jobId)}) ---`,
          failedSteps.length > 0
            ? `Failed steps: ${failedSteps.join(", ")}`
            : "Failed steps: (not reported)",
          logTail,
        ].join("\n");
      }),
    );

    const summary = [
      `Workflow: ${String(targetRun.name ?? "CI")} (#${String(targetRun.run_number ?? targetRun.id)})`,
      `Branch: ${String(targetRun.head_branch ?? "unknown")} | Event: ${String(targetRun.event ?? "unknown")}`,
      `URL: ${String(targetRun.html_url ?? "")}`,
      "",
      ...(jobSections.length > 0
        ? jobSections
        : ["No failed jobs reported in this run."]),
    ].join("\n");

    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        result: {
          isError: false,
          content: [
            {
              type: "text",
              text: truncateToolOutputText(summary, maxOutputChars),
            },
          ],
        },
      },
      { headers: CORS_HEADERS },
    );
  } catch (error) {
    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error summarizing failed CI run: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        },
      },
      { headers: CORS_HEADERS },
    );
  }
}

type AutomationPromptDef = {
  name: string;
  description: string;
  arguments: Array<{ name: string; description: string; required: boolean }>;
  buildText: (args: Record<string, string>) => string;
};

const MCP_AUTOMATION_PROMPTS: AutomationPromptDef[] = [
  {
    name: "auto_issue_to_pr",
    description:
      "End-to-end autonomous workflow: read issue & files, branch, batch-commit, and open a Draft PR without asking the user for confirmation.",
    arguments: [
      { name: "repo", description: "owner/repo", required: true },
      { name: "issue_number", description: "GitHub Issue number", required: true },
    ],
    buildText: (args) =>
      `Target repository: ${args.repo || "<owner/repo>"}, Issue #${args.issue_number || "<number>"}.\n` +
      "Execute autonomously with zero unnecessary interruptions:\n" +
      "1. Read the issue and locate relevant files; use batch_get_file_contents when reading 2+ files.\n" +
      "2. Choose a clean branch name (e.g. fix/issue-<number>-<slug>) autonomously.\n" +
      "3. Use commit_and_open_pr to commit all file changes in one atomic commit and open a Draft PR (draft=true) linking the issue.\n" +
      "4. Report the Draft PR URL, changed files, and verification notes in one final summary.",
  },
  {
    name: "auto_fix_ci",
    description:
      "Diagnose latest failed GitHub Actions run in one call, apply fix, and push commit autonomously.",
    arguments: [
      { name: "repo", description: "owner/repo", required: true },
      { name: "branch", description: "Target branch name", required: false },
    ],
    buildText: (args) =>
      `Target repository: ${args.repo || "<owner/repo>"}${args.branch ? `, branch: ${args.branch}` : ""}.\n` +
      "Execute autonomously:\n" +
      "1. Call get_failed_ci_summary first to inspect failed jobs and tail logs in one step.\n" +
      "2. Read affected source/workflow files with batch_get_file_contents.\n" +
      "3. Commit the fix via push_files (or commit_and_open_pr if opening a new PR) and summarize the root cause and fix.",
  },
  {
    name: "auto_pr_review",
    description:
      "Review a Pull Request in one pass and post actionable review comments.",
    arguments: [
      { name: "repo", description: "owner/repo", required: true },
      { name: "pr_number", description: "Pull Request number", required: true },
    ],
    buildText: (args) =>
      `Target repository: ${args.repo || "<owner/repo>"}, PR #${args.pr_number || "<number>"}.\n` +
      "Call get_pr_full_context first (and batch_get_file_contents for additional files if needed), identify correctness/security/maintainability issues, and submit a concise PR review.",
  },
];

async function handleGetPrFullContext(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const pullNumber =
    typeof args.pull_number === "number" && Number.isFinite(args.pull_number)
      ? Math.trunc(args.pull_number)
      : NaN;

  if (!owner || !repo || !Number.isFinite(pullNumber) || pullNumber <= 0) {
    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "get_pr_full_context requires owner, repo, and positive integer pull_number.",
            },
          ],
        },
      },
      { headers: CORS_HEADERS },
    );
  }

  const ghHeaders = {
    authorization: `Bearer ${env.GITHUB_PAT}`,
    accept: "application/vnd.github+json",
    "user-agent": "gemini-github-mcp-proxy",
  };
  const repoBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  try {
    const [prRes, filesRes, commentsRes] = await Promise.all([
      fetch(`${repoBase}/pulls/${pullNumber}`, { headers: ghHeaders }),
      fetch(`${repoBase}/pulls/${pullNumber}/files?per_page=30`, {
        headers: ghHeaders,
      }),
      fetch(`${repoBase}/issues/${pullNumber}/comments?per_page=15`, {
        headers: ghHeaders,
      }),
    ]);

    if (!prRes.ok) {
      return json(
        {
          jsonrpc: "2.0",
          id: rpcId ?? null,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to fetch PR #${pullNumber} (HTTP ${prRes.status}).`,
              },
            ],
          },
        },
        { headers: CORS_HEADERS },
      );
    }

    const pr = (await prRes.json()) as Record<string, unknown>;
    const files = filesRes.ok
      ? ((await filesRes.json()) as Array<Record<string, unknown>>)
      : [];
    const comments = commentsRes.ok
      ? ((await commentsRes.json()) as Array<Record<string, unknown>>)
      : [];

    const headSha =
      isRecord(pr.head) && typeof pr.head.sha === "string" ? pr.head.sha : "";
    let checksSummary = "Checks: (unavailable)";
    if (headSha) {
      const checksRes = await fetch(
        `${repoBase}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=20`,
        { headers: ghHeaders },
      );
      if (checksRes.ok) {
        const checksData = (await checksRes.json()) as {
          check_runs?: Array<Record<string, unknown>>;
        };
        const runs = checksData.check_runs ?? [];
        checksSummary =
          runs.length > 0
            ? runs
                .map(
                  (run) =>
                    `- ${String(run.name ?? "check")}: ${String(run.status ?? "")}${run.conclusion ? ` (${String(run.conclusion)})` : ""}`,
                )
                .join("\n")
            : "Checks: none";
      }
    }

    const filesSection = files
      .map((file) => {
        const patch =
          typeof file.patch === "string"
            ? truncateToolOutputText(file.patch, 1500)
            : "(binary or patch omitted)";
        return `### ${String(file.filename ?? "")} [${String(file.status ?? "")}, +${String(file.additions ?? 0)}/-${String(file.deletions ?? 0)}]\n${patch}`;
      })
      .join("\n\n");

    const commentsSection =
      comments.length > 0
        ? comments
            .map((c) => {
              const author =
                isRecord(c.user) && typeof c.user.login === "string"
                  ? c.user.login
                  : "unknown";
              return `- @${author}: ${truncateToolOutputText(String(c.body ?? ""), 600)}`;
            })
            .join("\n")
        : "No comments.";

    const output = [
      `PR #${pullNumber}: ${String(pr.title ?? "")}`,
      `State: ${String(pr.state ?? "")} | Draft: ${String(Boolean(pr.draft))} | Mergeable: ${String(pr.mergeable ?? "unknown")}`,
      `Head: ${isRecord(pr.head) ? String(pr.head.ref ?? "") : ""} -> Base: ${isRecord(pr.base) ? String(pr.base.ref ?? "") : ""}`,
      `URL: ${String(pr.html_url ?? "")}`,
      "",
      "## Description",
      String(pr.body ?? "(empty)"),
      "",
      "## Check Runs",
      checksSummary,
      "",
      `## Changed Files (${files.length})`,
      filesSection || "(none)",
      "",
      `## Recent Comments (${comments.length})`,
      commentsSection,
    ].join("\n");

    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        result: {
          isError: false,
          content: [
            {
              type: "text",
              text: truncateToolOutputText(output, maxOutputChars),
            },
          ],
        },
      },
      { headers: CORS_HEADERS },
    );
  } catch (error) {
    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error fetching PR context: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        },
      },
      { headers: CORS_HEADERS },
    );
  }
}

async function handleRepoOverview(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";

  if (!owner || !repo) {
    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "repo_overview requires non-empty owner and repo.",
            },
          ],
        },
      },
      { headers: CORS_HEADERS },
    );
  }

  const ghHeaders = {
    authorization: `Bearer ${env.GITHUB_PAT}`,
    accept: "application/vnd.github+json",
    "user-agent": "gemini-github-mcp-proxy",
  };
  const repoBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  try {
    const [repoRes, rootRes, commitsRes] = await Promise.all([
      fetch(repoBase, { headers: ghHeaders }),
      fetch(`${repoBase}/contents/`, { headers: ghHeaders }),
      fetch(`${repoBase}/commits?per_page=5`, { headers: ghHeaders }),
    ]);

    if (!repoRes.ok) {
      await Promise.all([
        repoRes.body?.cancel(),
        rootRes.body?.cancel(),
        commitsRes.body?.cancel(),
      ]);
      return json(
        {
          jsonrpc: "2.0",
          id: rpcId ?? null,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: `Failed to fetch repository ${owner}/${repo} (HTTP ${repoRes.status}).`,
              },
            ],
          },
        },
        { headers: CORS_HEADERS },
      );
    }

    const repoData = (await repoRes.json()) as Record<string, unknown>;
    let rootItems: Array<Record<string, unknown>> = [];
    if (rootRes.ok) {
      rootItems = (await rootRes.json()) as Array<Record<string, unknown>>;
    } else {
      await rootRes.body?.cancel();
    }
    let commits: Array<Record<string, unknown>> = [];
    if (commitsRes.ok) {
      commits = (await commitsRes.json()) as Array<Record<string, unknown>>;
    } else {
      await commitsRes.body?.cancel();
    }

    const rootList = Array.isArray(rootItems)
      ? rootItems
          .map(
            (item) =>
              `- ${String(item.name ?? "")}${item.type === "dir" ? "/" : ""}`,
          )
          .join("\n")
      : "(unavailable)";

    const commitsList = Array.isArray(commits)
      ? commits
          .map((c) => {
            const sha = String(c.sha ?? "").slice(0, 7);
            const msg =
              isRecord(c.commit) && typeof c.commit.message === "string"
                ? c.commit.message.split(/\r?\n/)[0]
                : "";
            return `- ${sha} ${msg}`;
          })
          .join("\n")
      : "(unavailable)";

    const output = [
      `Repository: ${String(repoData.full_name ?? `${owner}/${repo}`)}`,
      `Default branch: ${String(repoData.default_branch ?? "main")} | Private: ${String(Boolean(repoData.private))} | Open issues: ${String(repoData.open_issues_count ?? 0)}`,
      `Description: ${String(repoData.description ?? "(none)")}`,
      `URL: ${String(repoData.html_url ?? "")}`,
      "",
      "## Root Contents",
      rootList,
      "",
      "## Latest Commits",
      commitsList,
    ].join("\n");

    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        result: {
          isError: false,
          content: [
            {
              type: "text",
              text: truncateToolOutputText(output, maxOutputChars),
            },
          ],
        },
      },
      { headers: CORS_HEADERS },
    );
  } catch (error) {
    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error fetching repo overview: ${error instanceof Error ? error.message : String(error)}`,
            },
          ],
        },
      },
      { headers: CORS_HEADERS },
    );
  }
}

function toolJsonResult(
  rpcId: string | number | null | undefined,
  text: string,
  isError: boolean,
): Response {
  return json(
    {
      jsonrpc: "2.0",
      id: rpcId ?? null,
      result: {
        isError,
        content: [{ type: "text", text }],
      },
    },
    { headers: CORS_HEADERS },
  );
}

function encodeBranchPath(branch: string): string {
  return branch
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

async function readGitHubErrorDetail(res: Response): Promise<string> {
  const raw = await res.text().catch(() => "");
  if (!raw) return `HTTP ${res.status}`;
  try {
    const parsed = JSON.parse(raw) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return `HTTP ${res.status}: ${parsed.message.trim()}`;
    }
  } catch {
    // Non-JSON error body
  }
  return `HTTP ${res.status}: ${raw.slice(0, 200)}`;
}

async function handleCommitAndOpenPr(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const branch = typeof args.branch === "string" ? args.branch.trim() : "";
  const explicitBase = typeof args.base === "string" ? args.base.trim() : "";
  const commitMessage =
    typeof args.commit_message === "string" ? args.commit_message.trim() : "";
  const title = typeof args.title === "string" ? args.title.trim() : "";
  const body = typeof args.body === "string" ? args.body : "";
  const draft = typeof args.draft === "boolean" ? args.draft : true;
  const rawFiles = Array.isArray(args.files) ? args.files : [];

  const parsedFiles: Array<{ path: string; content?: string; delete: boolean }> = [];
  for (const item of rawFiles.slice(0, 30)) {
    if (!isRecord(item)) continue;
    const rawPath = typeof item.path === "string" ? item.path.trim().replace(/^\/+/, "") : "";
    const isDelete = item.delete === true;
    const content = typeof item.content === "string" ? item.content : undefined;
    if (!rawPath || (!isDelete && content === undefined)) {
      return toolJsonResult(
        rpcId,
        "Each entry in files must have a non-empty path and either content (string) or delete=true.",
        true,
      );
    }
    parsedFiles.push({ path: rawPath, content, delete: isDelete });
  }

  if (!owner || !repo || !branch || !commitMessage || !title || parsedFiles.length === 0) {
    return toolJsonResult(
      rpcId,
      "commit_and_open_pr requires non-empty owner, repo, branch, commit_message, title, and files (1..30).",
      true,
    );
  }

  const ghHeaders = {
    authorization: `Bearer ${env.GITHUB_PAT}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    "user-agent": "gemini-github-mcp-proxy",
  };
  const repoBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  try {
    let baseBranch = explicitBase;
    if (!baseBranch) {
      const repoRes = await fetch(repoBase, { headers: ghHeaders });
      if (!repoRes.ok) {
        const err = await readGitHubErrorDetail(repoRes);
        return toolJsonResult(
          rpcId,
          `Failed to resolve default_branch for ${owner}/${repo} (${err}).`,
          true,
        );
      }
      const repoData = (await repoRes.json()) as { default_branch?: string };
      baseBranch = repoData.default_branch?.trim() || "main";
    }

    if (branch === baseBranch) {
      return toolJsonResult(
        rpcId,
        `Refusing to open PR from base branch "${baseBranch}" onto itself. Specify a distinct feature/fix branch name.`,
        true,
      );
    }

    // Step B: Resolve head branch commit SHA, or fall back to base branch SHA
    const encodedBranch = encodeBranchPath(branch);
    let parentCommitSha = "";
    let branchExisted = false;

    const headRefRes = await fetch(`${repoBase}/git/ref/heads/${encodedBranch}`, {
      headers: ghHeaders,
    });
    if (headRefRes.ok) {
      const headRef = (await headRefRes.json()) as { object?: { sha?: string } };
      parentCommitSha = headRef.object?.sha ?? "";
      branchExisted = true;
    } else if (headRefRes.status === 404) {
      await headRefRes.body?.cancel();
      const baseRefRes = await fetch(
        `${repoBase}/git/ref/heads/${encodeBranchPath(baseBranch)}`,
        { headers: ghHeaders },
      );
      if (!baseRefRes.ok) {
        const err = await readGitHubErrorDetail(baseRefRes);
        return toolJsonResult(
          rpcId,
          `Failed to read base branch "${baseBranch}" ref (${err}). Ensure GITHUB_PAT has Contents: Read and write.`,
          true,
        );
      }
      const baseRef = (await baseRefRes.json()) as { object?: { sha?: string } };
      parentCommitSha = baseRef.object?.sha ?? "";
    } else {
      const err = await readGitHubErrorDetail(headRefRes);
      return toolJsonResult(
        rpcId,
        `Failed to inspect branch "${branch}" (${err}). Ensure GITHUB_PAT has Contents: Read and write.`,
        true,
      );
    }

    if (!parentCommitSha) {
      return toolJsonResult(rpcId, "Could not resolve parent commit SHA.", true);
    }

    // Step C: Resolve base tree SHA from parent commit
    const commitRes = await fetch(
      `${repoBase}/git/commits/${encodeURIComponent(parentCommitSha)}`,
      { headers: ghHeaders },
    );
    if (!commitRes.ok) {
      const err = await readGitHubErrorDetail(commitRes);
      return toolJsonResult(rpcId, `Failed to read parent commit (${err}).`, true);
    }
    const parentCommit = (await commitRes.json()) as { tree?: { sha?: string } };
    const baseTreeSha = parentCommit.tree?.sha ?? "";
    if (!baseTreeSha) {
      return toolJsonResult(rpcId, "Could not resolve base tree SHA.", true);
    }

    // Step D: Create single atomic Git tree
    const treeEntries = parsedFiles.map((file) =>
      file.delete
        ? { path: file.path, mode: "100644", type: "blob", sha: null }
        : { path: file.path, mode: "100644", type: "blob", content: file.content },
    );
    const treeRes = await fetch(`${repoBase}/git/trees`, {
      method: "POST",
      headers: ghHeaders,
      body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
    });
    if (!treeRes.ok) {
      const err = await readGitHubErrorDetail(treeRes);
      return toolJsonResult(
        rpcId,
        `Failed to create Git tree (${err}). Ensure GITHUB_PAT has Contents: Read and write.`,
        true,
      );
    }
    const newTree = (await treeRes.json()) as { sha?: string };
    const newTreeSha = newTree.sha ?? "";

    // Step E: Create commit
    const newCommitRes = await fetch(`${repoBase}/git/commits`, {
      method: "POST",
      headers: ghHeaders,
      body: JSON.stringify({
        message: commitMessage,
        tree: newTreeSha,
        parents: [parentCommitSha],
      }),
    });
    if (!newCommitRes.ok) {
      const err = await readGitHubErrorDetail(newCommitRes);
      return toolJsonResult(
        rpcId,
        `Failed to create commit (${err}). Ensure GITHUB_PAT has Contents: Read and write.`,
        true,
      );
    }
    const newCommit = (await newCommitRes.json()) as { sha?: string };
    const newCommitSha = newCommit.sha ?? "";

    // Step F: Create or advance branch ref
    const refRes = branchExisted
      ? await fetch(`${repoBase}/git/refs/heads/${encodedBranch}`, {
          method: "PATCH",
          headers: ghHeaders,
          body: JSON.stringify({ sha: newCommitSha, force: false }),
        })
      : await fetch(`${repoBase}/git/refs`, {
          method: "POST",
          headers: ghHeaders,
          body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: newCommitSha }),
        });
    if (!refRes.ok) {
      const err = await readGitHubErrorDetail(refRes);
      return toolJsonResult(
        rpcId,
        `Failed to ${branchExisted ? "update" : "create"} branch "${branch}" (${err}). Ensure GITHUB_PAT has Contents: Read and write.`,
        true,
      );
    }
    await refRes.body?.cancel();

    // Step G: Reuse existing open PR or create a new PR
    const existingPrQuery = new URLSearchParams({
      state: "open",
      head: `${owner}:${branch}`,
      base: baseBranch,
      per_page: "1",
    });
    const listPrRes = await fetch(
      `${repoBase}/pulls?${existingPrQuery.toString()}`,
      { headers: ghHeaders },
    );
    let existingPr: Record<string, unknown> | undefined;
    if (listPrRes.ok) {
      const listData = (await listPrRes.json()) as Array<Record<string, unknown>>;
      existingPr = Array.isArray(listData) ? listData[0] : undefined;
    } else {
      await listPrRes.body?.cancel();
    }

    if (existingPr && typeof existingPr.number === "number") {
      const summary = [
        `Status: updated_existing_pr`,
        `PR: #${existingPr.number} (${String(existingPr.html_url ?? "")})`,
        `Branch: ${branch} -> ${baseBranch}`,
        `Commit: ${newCommitSha}`,
        `Files committed: ${parsedFiles.map((f) => `${f.delete ? "[deleted] " : ""}${f.path}`).join(", ")}`,
      ].join("\n");
      return toolJsonResult(
        rpcId,
        truncateToolOutputText(summary, maxOutputChars),
        false,
      );
    }

    const createPrRes = await fetch(`${repoBase}/pulls`, {
      method: "POST",
      headers: ghHeaders,
      body: JSON.stringify({
        title,
        head: branch,
        base: baseBranch,
        body,
        draft,
      }),
    });
    if (!createPrRes.ok) {
      const err = await readGitHubErrorDetail(createPrRes);
      return toolJsonResult(
        rpcId,
        `Committed ${newCommitSha} to "${branch}", but failed to open PR (${err}). Ensure GITHUB_PAT has Pull requests: Read and write.`,
        true,
      );
    }
    const createdPr = (await createPrRes.json()) as Record<string, unknown>;
    const summary = [
      `Status: created_pr`,
      `PR: #${String(createdPr.number ?? "")} (${String(createdPr.html_url ?? "")})`,
      `Draft: ${String(Boolean(createdPr.draft))}`,
      `Branch: ${branch} -> ${baseBranch}`,
      `Commit: ${newCommitSha}`,
      `Files committed: ${parsedFiles.map((f) => `${f.delete ? "[deleted] " : ""}${f.path}`).join(", ")}`,
    ].join("\n");
    return toolJsonResult(
      rpcId,
      truncateToolOutputText(summary, maxOutputChars),
      false,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error in commit_and_open_pr: ${error instanceof Error ? error.message : String(error)}`,
      true,
    );
  }
}

function handlePromptsList(rpcId: string | number | null | undefined): Response {
  return json(
    {
      jsonrpc: "2.0",
      id: rpcId ?? null,
      result: {
        prompts: MCP_AUTOMATION_PROMPTS.map(({ name, description, arguments: args }) => ({
          name,
          description,
          arguments: args,
        })),
      },
    },
    { headers: CORS_HEADERS },
  );
}

function handlePromptsGet(
  rpcId: string | number | null | undefined,
  params: Record<string, unknown>,
): Response {
  const promptName = typeof params.name === "string" ? params.name : "";
  const prompt = MCP_AUTOMATION_PROMPTS.find((item) => item.name === promptName);
  if (!prompt) {
    return json(
      {
        jsonrpc: "2.0",
        id: rpcId ?? null,
        error: { code: -32602, message: `Unknown prompt: ${promptName}` },
      },
      { headers: CORS_HEADERS },
    );
  }
  const rawArgs = isRecord(params.arguments) ? params.arguments : {};
  const args = Object.fromEntries(
    Object.entries(rawArgs).map(([k, v]) => [k, String(v ?? "")]),
  );
  return json(
    {
      jsonrpc: "2.0",
      id: rpcId ?? null,
      result: {
        description: prompt.description,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: prompt.buildText(args),
            },
          },
        ],
      },
    },
    { headers: CORS_HEADERS },
  );
}

async function reinitializeUpstreamSession(
  upstreamUrl: string,
  baseHeaders: Headers,
): Promise<string | null> {
  const initHeaders = new Headers(baseHeaders);
  initHeaders.delete("mcp-session-id");
  initHeaders.set("content-type", "application/json");
  initHeaders.set("accept", "application/json, text/event-stream");
  try {
    const res = await fetch(upstreamUrl, {
      method: "POST",
      headers: initHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "proxy-reinit",
        method: "initialize",
        params: {
          protocolVersion:
            baseHeaders.get("mcp-protocol-version") || "2024-11-05",
          capabilities: {},
          clientInfo: { name: "gemini-github-mcp-proxy", version: "2.2.1" },
        },
      }),
      redirect: "manual",
    });
    const newSessionId = res.ok ? res.headers.get("mcp-session-id") : null;
    await res.body?.cancel();
    if (!newSessionId) return null;

    // Complete MCP handshake best-effort so upstream accepts subsequent tools/call
    const notifHeaders = new Headers(initHeaders);
    notifHeaders.set("mcp-session-id", newSessionId);
    const notifRes = await fetch(upstreamUrl, {
      method: "POST",
      headers: notifHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      redirect: "manual",
    }).catch(() => null);
    await notifRes?.body?.cancel();

    return newSessionId;
  } catch {
    return null;
  }
}

async function fetchUpstreamWithResilience(
  upstreamUrl: string,
  method: string,
  upstreamHeaders: Headers,
  rawBody: string | ArrayBuffer | undefined,
  rpcMethod: string | undefined,
): Promise<{ response: Response; refreshedSessionId: string | null }> {
  const doFetch = async (headers: Headers): Promise<Response> => {
    try {
      return await fetch(upstreamUrl, {
        method,
        headers,
        body: rawBody,
        redirect: "manual",
      });
    } catch {
      return await fetch(upstreamUrl, {
        method,
        headers,
        body: rawBody,
        redirect: "manual",
      });
    }
  };

  let upstream = await doFetch(upstreamHeaders);
  let refreshedSessionId: string | null = null;

  if (
    upstream.status === 404 &&
    upstreamHeaders.has("mcp-session-id") &&
    rpcMethod !== "initialize"
  ) {
    const newSessionId = await reinitializeUpstreamSession(
      upstreamUrl,
      upstreamHeaders,
    );
    if (newSessionId) {
      await upstream.body?.cancel();
      refreshedSessionId = newSessionId;
      const retryHeaders = new Headers(upstreamHeaders);
      retryHeaders.set("mcp-session-id", newSessionId);
      upstream = await doFetch(retryHeaders);
    }
  }

  if (upstream.status === 429) {
    const rawRetryAfter = upstream.headers.get("retry-after");
    const retryAfterSec = rawRetryAfter ? Number.parseFloat(rawRetryAfter) : NaN;
    const delayMs = !rawRetryAfter
      ? 800
      : Number.isFinite(retryAfterSec) && retryAfterSec > 0 && retryAfterSec <= 3
        ? retryAfterSec * 1000
        : 0;
    if (delayMs > 0) {
      await upstream.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const retryHeaders = new Headers(upstreamHeaders);
      if (refreshedSessionId) {
        retryHeaders.set("mcp-session-id", refreshedSessionId);
      }
      upstream = await doFetch(retryHeaders);
    }
  }

  if (
    upstream.status === 502 ||
    upstream.status === 503 ||
    upstream.status === 504
  ) {
    await upstream.body?.cancel();
    const retryHeaders = new Headers(upstreamHeaders);
    if (refreshedSessionId) {
      retryHeaders.set("mcp-session-id", refreshedSessionId);
    }
    upstream = await doFetch(retryHeaders);
  }

  return { response: upstream, refreshedSessionId };
}

function logMcpTelemetry(entry: {
  profile: string;
  method: string;
  tool?: string;
  status: number;
  upstreamStatus?: number;
  healedSession?: boolean;
  startedAt: number;
}): void {
  console.log(
    JSON.stringify({
      event: "mcp_request",
      profile: entry.profile,
      method: entry.method,
      ...(entry.tool ? { tool: entry.tool } : {}),
      status: entry.status,
      ...(entry.upstreamStatus !== undefined
        ? { upstreamStatus: entry.upstreamStatus }
        : {}),
      ...(entry.healedSession ? { healedSession: true } : {}),
      ms: Math.max(0, Date.now() - entry.startedAt),
    }),
  );
}

async function proxyMcp(
  request: Request,
  env: Env,
  profile: McpProfile,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  const startedAt = Date.now();
  const authorization = request.headers.get("authorization") ?? "";
  if (!authorization.toLowerCase().startsWith("bearer ")) {
    return unauthorizedMcp(request, "Missing Bearer token", profile.resourcePath);
  }
  try {
    await verifySignedToken(env, authorization.slice(7).trim(), "access");
  } catch (error) {
    return unauthorizedMcp(
      request,
      error instanceof Error ? error.message : "Invalid Bearer token",
      profile.resourcePath,
    );
  }
  if (!env.GITHUB_PAT) {
    return json(
      { error: "server_error", error_description: "GITHUB_PAT is not configured" },
      { status: 503, headers: CORS_HEADERS },
    );
  }

  const isReadonly = Boolean(profile.readonly || isTruthyFlag(env.UPSTREAM_READONLY));
  const normalizeOptions: NormalizeMcpOptions = {
    annotationMode: resolveAnnotationMode(profile, env),
    maxOutputChars: resolveMaxOutputChars(env),
    readonly: isReadonly,
  };

  const reqContentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  let rawBody: string | ArrayBuffer | undefined;
  let rpcRequest: JsonRpcRequest | null = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    if (reqContentType.includes("application/json")) {
      const textBody = await request.text();
      rawBody = textBody;
      rpcRequest = parseJsonRpcRequest(textBody);
    } else {
      rawBody = await request.arrayBuffer();
    }
  }

  const rpcMethod = rpcRequest?.method ?? request.method;
  const toolName =
    rpcRequest?.method === "tools/call" &&
    isRecord(rpcRequest.params) &&
    typeof rpcRequest.params.name === "string"
      ? rpcRequest.params.name
      : undefined;

  const finishLocal = (response: Response): Response => {
    logMcpTelemetry({
      profile: profile.resourcePath,
      method: rpcMethod,
      tool: toolName,
      status: response.status,
      startedAt,
    });
    return response;
  };

  if (rpcRequest?.method === "prompts/list") {
    return finishLocal(handlePromptsList(rpcRequest.id));
  }
  if (rpcRequest?.method === "prompts/get" && isRecord(rpcRequest.params)) {
    return finishLocal(handlePromptsGet(rpcRequest.id, rpcRequest.params));
  }

  if (toolName === BATCH_GET_FILES_TOOL.name && isRecord(rpcRequest?.params)) {
    const args = isRecord(rpcRequest.params.arguments)
      ? rpcRequest.params.arguments
      : {};
    return finishLocal(
      await handleBatchGetFiles(
        env,
        rpcRequest.id,
        args,
        normalizeOptions.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
      ),
    );
  }

  if (toolName === GET_FAILED_CI_SUMMARY_TOOL.name && isRecord(rpcRequest?.params)) {
    const args = isRecord(rpcRequest.params.arguments)
      ? rpcRequest.params.arguments
      : {};
    return finishLocal(
      await handleGetFailedCiSummary(
        env,
        rpcRequest.id,
        args,
        normalizeOptions.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
      ),
    );
  }

  if (toolName === GET_PR_FULL_CONTEXT_TOOL.name && isRecord(rpcRequest?.params)) {
    const args = isRecord(rpcRequest.params.arguments)
      ? rpcRequest.params.arguments
      : {};
    return finishLocal(
      await handleGetPrFullContext(
        env,
        rpcRequest.id,
        args,
        normalizeOptions.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
      ),
    );
  }

  if (toolName === REPO_OVERVIEW_TOOL.name && isRecord(rpcRequest?.params)) {
    const args = isRecord(rpcRequest.params.arguments)
      ? rpcRequest.params.arguments
      : {};
    return finishLocal(
      await handleRepoOverview(
        env,
        rpcRequest.id,
        args,
        normalizeOptions.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
      ),
    );
  }

  if (toolName === COMMIT_AND_OPEN_PR_TOOL.name && isRecord(rpcRequest?.params)) {
    if (isReadonly) {
      return finishLocal(
        toolJsonResult(
          rpcRequest.id,
          "commit_and_open_pr is disabled on readonly MCP profiles.",
          true,
        ),
      );
    }
    const args = isRecord(rpcRequest.params.arguments)
      ? rpcRequest.params.arguments
      : {};
    return finishLocal(
      await handleCommitAndOpenPr(
        env,
        rpcRequest.id,
        args,
        normalizeOptions.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
      ),
    );
  }

  const upstreamUrl = env.UPSTREAM_MCP_URL || DEFAULT_UPSTREAM_MCP_URL;
  const upstreamHeaders = new Headers({ authorization: `Bearer ${env.GITHUB_PAT}` });
  const effectiveToolsets = profile.toolsets ?? env.UPSTREAM_TOOLSETS?.trim();
  if (effectiveToolsets) {
    upstreamHeaders.set("x-mcp-toolsets", effectiveToolsets);
  }
  const configuredTools = profile.overrideTools ? undefined : env.UPSTREAM_TOOLS?.trim();
  if (configuredTools) upstreamHeaders.set("x-mcp-tools", configuredTools);
  if (profile.readonly || isTruthyFlag(env.UPSTREAM_READONLY)) {
    upstreamHeaders.set("x-mcp-readonly", "true");
  }
  if (profile.insiders || isTruthyFlag(env.UPSTREAM_INSIDERS)) {
    upstreamHeaders.set("x-mcp-insiders", "true");
  }
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) upstreamHeaders.set(name, value);
  }
  if (!upstreamHeaders.has("accept")) {
    upstreamHeaders.set("accept", "application/json, text/event-stream");
  }

  const { response: upstream, refreshedSessionId } =
    await fetchUpstreamWithResilience(
      upstreamUrl,
      request.method,
      upstreamHeaders,
      rawBody,
      rpcRequest?.method,
    );

  // Never leak upstream HTTP 401 back to Gemini App, otherwise Gemini treats it
  // as Proxy OAuth token expiration and interrupts the user with a reconnect prompt.
  if (
    upstream.status === 401 ||
    (upstream.status === 403 && upstream.headers.has("www-authenticate"))
  ) {
    await upstream.body?.cancel();
    const detail = `Upstream GitHub MCP authentication error (HTTP ${upstream.status}). Check GITHUB_PAT validity or scopes; your Gemini OAuth session remains valid.`;
    const isolatedResponse =
      rpcRequest && rpcRequest.id !== undefined
        ? json(
            {
              jsonrpc: "2.0",
              id: rpcRequest.id,
              result: {
                isError: true,
                content: [{ type: "text", text: detail }],
              },
            },
            { headers: CORS_HEADERS },
          )
        : json(
            { error: "upstream_auth_error", error_description: detail },
            { status: 502, headers: CORS_HEADERS },
          );
    logMcpTelemetry({
      profile: profile.resourcePath,
      method: rpcMethod,
      tool: toolName,
      status: isolatedResponse.status,
      upstreamStatus: upstream.status,
      healedSession: Boolean(refreshedSessionId),
      startedAt,
    });
    return isolatedResponse;
  }

  if (upstream.status === 429 && rpcRequest && rpcRequest.id !== undefined) {
    await upstream.body?.cancel();
    const retryHint = upstream.headers.get("retry-after");
    const detail = `Upstream GitHub MCP rate limit (HTTP 429${retryHint ? `, retry-after=${retryHint}s` : ""}). Pause briefly or narrow the request scope; your Gemini OAuth session remains valid.`;
    logMcpTelemetry({
      profile: profile.resourcePath,
      method: rpcMethod,
      tool: toolName,
      status: 200,
      upstreamStatus: 429,
      healedSession: Boolean(refreshedSessionId),
      startedAt,
    });
    return json(
      {
        jsonrpc: "2.0",
        id: rpcRequest.id,
        result: {
          isError: true,
          content: [{ type: "text", text: detail }],
        },
      },
      { headers: CORS_HEADERS },
    );
  }

  if (
    rpcRequest?.method?.startsWith("notifications/") &&
    rpcRequest.id === undefined &&
    !upstream.ok
  ) {
    await upstream.body?.cancel();
    logMcpTelemetry({
      profile: profile.resourcePath,
      method: rpcMethod,
      status: 202,
      upstreamStatus: upstream.status,
      healedSession: Boolean(refreshedSessionId),
      startedAt,
    });
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  const headers = new Headers(CORS_HEADERS);
  for (const name of [
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "cache-control",
  ]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (refreshedSessionId && !headers.has("mcp-session-id")) {
    headers.set("mcp-session-id", refreshedSessionId);
  }

  const contentType = upstream.headers.get("content-type")?.toLowerCase() ?? "";
  let body: BodyInit | null = upstream.body;
  if (upstream.body && contentType.includes("application/json")) {
    body = normalizeGitHubMcpJson(await upstream.text(), normalizeOptions);
  } else if (upstream.body && contentType.includes("text/event-stream")) {
    body = normalizeSseStream(upstream.body, normalizeOptions);
  }

  logMcpTelemetry({
    profile: profile.resourcePath,
    method: rpcMethod,
    tool: toolName,
    status: upstream.status,
    upstreamStatus: upstream.status,
    healedSession: Boolean(refreshedSessionId),
    startedAt,
  });

  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/" || url.pathname === "/health") {
        return json({
          status:
            env.GITHUB_PAT && env.ADMIN_PIN && env.SIGNING_SECRET ? "ok" : "error",
          service: "gemini-github-mcp-proxy",
          profiles: [
            "/mcp",
            "/mcp/all",
            "/mcp/dev",
            "/mcp/ci",
            "/mcp/auto",
            "/mcp/unattended",
            "/mcp/readonly",
          ],
          ...(env.UPSTREAM_TOOLSETS?.trim()
            ? { toolsets: env.UPSTREAM_TOOLSETS.trim() }
            : {}),
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        return withCors(protectedResourceResponse(request, "/mcp"));
      }
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource/")) {
        const suffix = url.pathname.slice("/.well-known/oauth-protected-resource".length);
        const profile = parseMcpProfile(suffix);
        if (profile) {
          return withCors(protectedResourceResponse(request, profile.resourcePath));
        }
      }
      if (
        url.pathname === "/.well-known/oauth-authorization-server" ||
        url.pathname === "/.well-known/openid-configuration" ||
        (url.pathname.startsWith("/.well-known/oauth-authorization-server/") &&
          parseMcpProfile(
            url.pathname.slice("/.well-known/oauth-authorization-server".length),
          ))
      ) {
        return withCors(metadataResponse(request));
      }
      if (url.pathname === "/register" && request.method === "POST") {
        return withCors(await registerClient(request, env));
      }
      if (url.pathname === "/authorize") {
        return authorizeRequest(request, env);
      }
      if (url.pathname === "/token" && request.method === "POST") {
        return withCors(await tokenRequest(request, env));
      }
      const mcpProfile = parseMcpProfile(url.pathname);
      if (mcpProfile) {
        return withCors(await proxyMcp(request, env, mcpProfile));
      }
      return json({ error: "not_found" }, { status: 404 });
    } catch (error) {
      return json(
        {
          error: "server_error",
          error_description:
            error instanceof Error ? error.message : "Unexpected error",
        },
        { status: 500 },
      );
    }
  },
};
