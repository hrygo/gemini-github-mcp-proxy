#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

function loadPackageVersion() {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    if (typeof pkg.version === "string" && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fallback if package.json cannot be read
  }
  return "0.0.0";
}

export const SERVER_INFO = {
  name: "gemini-github-local-mcp",
  version: loadPackageVersion(),
};

const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_MAX_CHARS = 24_000;
const HARD_MAX_CHARS = 100_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const GITHUB_API_ORIGIN = "https://api.github.com";

const ALLOWED_GIT_REMOTE_ACTIONS = new Set(["fetch", "pull", "push"]);
const PROTECTED_BRANCHES = new Set(["main", "master"]);
const ALLOWED_WRITE_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function resolveGitBinary(env = process.env) {
  const candidates = [
    env.GIT_BIN,
    "/opt/homebrew/bin/git",
    "/usr/local/bin/git",
    "/usr/bin/git",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "git";
}

function unquoteYamlValue(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^['"]|['"]$/g, "");
}

export function parseGhHostsYamlToken(yamlText, targetHost = "github.com") {
  const lines = String(yamlText ?? "").split(/\r?\n/);
  let inTargetHost = false;
  let hostIndent = 0;
  let activeUser = null;
  let directToken = null;
  let inUsersBlock = false;
  let usersIndent = -1;
  let currentUser = null;
  let currentUserIndent = -1;
  const userTokens = new Map();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    // Top-level host entry (no leading whitespace)
    if (indent === 0 && trimmed.endsWith(":")) {
      const host = unquoteYamlValue(trimmed.slice(0, -1));
      inTargetHost = host === targetHost;
      hostIndent = 0;
      inUsersBlock = false;
      usersIndent = -1;
      currentUser = null;
      currentUserIndent = -1;
      continue;
    }

    if (!inTargetHost) continue;

    if (inUsersBlock && indent <= usersIndent) {
      inUsersBlock = false;
      currentUser = null;
      currentUserIndent = -1;
    }

    if (!inUsersBlock) {
      if (trimmed === "users:") {
        inUsersBlock = true;
        usersIndent = indent;
        continue;
      }
      const userMatch = trimmed.match(/^user\s*:\s*(.+)$/);
      if (userMatch && indent > hostIndent) {
        activeUser = unquoteYamlValue(userMatch[1]) || null;
        continue;
      }
      const tokenMatch = trimmed.match(/^oauth_token\s*:\s*(.+)$/);
      if (tokenMatch && indent > hostIndent && !directToken) {
        directToken = unquoteYamlValue(tokenMatch[1]) || null;
      }
      continue;
    }

    // Inside `users:` mapping
    if (trimmed.endsWith(":") && (currentUserIndent === -1 || indent <= currentUserIndent)) {
      currentUser = unquoteYamlValue(trimmed.slice(0, -1)) || null;
      currentUserIndent = indent;
      continue;
    }

    if (currentUser && indent > currentUserIndent) {
      const tokenMatch = trimmed.match(/^oauth_token\s*:\s*(.+)$/);
      if (tokenMatch) {
        const value = unquoteYamlValue(tokenMatch[1]);
        if (value) userTokens.set(currentUser, value);
      }
    }
  }

  if (activeUser && userTokens.has(activeUser)) {
    return userTokens.get(activeUser);
  }
  if (directToken) {
    return directToken;
  }
  if (userTokens.size > 0) {
    return userTokens.values().next().value;
  }
  return null;
}

export function parseGitCredentialPassword(output) {
  for (const line of String(output ?? "").split(/\r?\n/)) {
    if (line.startsWith("password=")) {
      const value = line.slice("password=".length).trim();
      if (value) return value;
    }
  }
  return null;
}

function readMacOsKeychainGhToken() {
  if (process.platform !== "darwin") return null;
  try {
    const token = execFileSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", "gh:github.com", "-w"],
      {
        encoding: "utf8",
        timeout: 3_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    return token || null;
  } catch {
    return null;
  }
}

function readGitCredentialToken(env = process.env) {
  try {
    const stdout = execFileSync(resolveGitBinary(env), ["credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
    });
    return parseGitCredentialPassword(stdout);
  } catch {
    return null;
  }
}

export function resolveGitHubToken(env = process.env) {
  const fromEnv = (env.GH_TOKEN || env.GITHUB_TOKEN || "").trim();
  if (fromEnv) return fromEnv;

  const configDir =
    env.GH_CONFIG_DIR?.trim() || join(homedir(), ".config", "gh");
  const hostsFile = join(configDir, "hosts.yml");
  if (existsSync(hostsFile)) {
    try {
      const content = readFileSync(hostsFile, "utf8");
      const token = parseGhHostsYamlToken(content, "github.com");
      if (token) return token;
    } catch {
      // Fall through to Keychain / git credential fallback
    }
  }

  const fromKeychain = readMacOsKeychainGhToken();
  if (fromKeychain) return fromKeychain;

  return readGitCredentialToken(env);
}

export function isTrustedRedirectUrl(location) {
  try {
    const parsed = new URL(location);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === "api.github.com" ||
      host.endsWith(".githubusercontent.com") ||
      host.endsWith(".blob.core.windows.net")
    );
  } catch {
    return false;
  }
}

function isGraphqlWriteOperation(query) {
  const cleaned = String(query ?? "")
    .replace(/#[^\n]*/g, "")
    .trim();
  return /^(?:mutation|subscription)\b/i.test(cleaned);
}

export function validateGitHubApiArgs(argsObj = {}, mode = "read") {
  if (mode !== "read" && mode !== "write") {
    return {
      ok: false,
      reason: `Unsupported API mode: "${mode}".`,
    };
  }

  const protocol = String(argsObj?.protocol ?? "rest").toLowerCase();
  if (protocol !== "rest" && protocol !== "graphql") {
    return {
      ok: false,
      reason: `Unsupported protocol: "${protocol}". Use "rest" or "graphql".`,
    };
  }

  if (protocol === "graphql") {
    const graphqlQuery = String(argsObj?.graphql_query ?? "").trim();
    if (!graphqlQuery) {
      return {
        ok: false,
        reason: "graphql_query is required when protocol is graphql.",
      };
    }
    if (mode === "read" && isGraphqlWriteOperation(graphqlQuery)) {
      return {
        ok: false,
        reason:
          "Blocked GraphQL mutation/subscription in github_api_read. Use github_api_write instead.",
      };
    }
    const variables = argsObj?.variables;
    if (
      variables !== undefined &&
      (typeof variables !== "object" ||
        variables === null ||
        Array.isArray(variables))
    ) {
      return {
        ok: false,
        reason: "variables must be a JSON object.",
      };
    }
    return {
      ok: true,
      protocol: "graphql",
      method: "POST",
      url: `${GITHUB_API_ORIGIN}/graphql`,
      body: {
        query: graphqlQuery,
        ...(variables ? { variables } : {}),
      },
    };
  }

  const method =
    mode === "read"
      ? "GET"
      : String(argsObj?.method ?? "POST").toUpperCase();

  if (mode === "read" && argsObj?.method !== undefined) {
    const requested = String(argsObj.method).toUpperCase();
    if (requested !== "GET") {
      return {
        ok: false,
        reason: `Blocked HTTP method "${requested}" in github_api_read. Use github_api_write for mutating calls.`,
      };
    }
  }

  if (mode === "write" && !ALLOWED_WRITE_HTTP_METHODS.has(method)) {
    return {
      ok: false,
      reason: `Unsupported write HTTP method: "${method}". Allowed: POST, PUT, PATCH, DELETE.`,
    };
  }

  const rawPath = String(argsObj?.path ?? "").trim();
  if (
    !rawPath.startsWith("/") ||
    rawPath.startsWith("//") ||
    rawPath.includes("://") ||
    rawPath.includes("..") ||
    rawPath.includes("\\") ||
    rawPath.includes("@") ||
    /[\s\r\n\0]/.test(rawPath)
  ) {
    return {
      ok: false,
      reason: `Invalid REST path: "${rawPath}". Must start with "/" and contain no protocol, "..", "@", or whitespace.`,
    };
  }

  const url = new URL(`${GITHUB_API_ORIGIN}${rawPath}`);
  if (url.origin !== GITHUB_API_ORIGIN) {
    return {
      ok: false,
      reason: "Blocked non-GitHub API origin.",
    };
  }

  if (argsObj?.query !== undefined) {
    if (
      typeof argsObj.query !== "object" ||
      argsObj.query === null ||
      Array.isArray(argsObj.query)
    ) {
      return { ok: false, reason: "query must be a key-value object." };
    }
    for (const [key, value] of Object.entries(argsObj.query)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
  }

  return {
    ok: true,
    protocol: "rest",
    method,
    url: url.toString(),
    body: mode === "write" ? argsObj?.body : undefined,
  };
}

function isColonDeleteRefspec(token) {
  const clean = String(token ?? "").replace(/^\+/, "");
  return clean.startsWith(":") && clean.length > 1;
}

function isProtectedBranchRef(token) {
  const clean = String(token ?? "").replace(/^\+/, "");
  const target = clean.includes(":") ? clean.split(":").pop() : clean;
  const stripped = String(target ?? "").replace(/^refs\/heads\//, "");
  return PROTECTED_BRANCHES.has(stripped);
}

export function validateGitRemoteArgs(action, rawArgs = []) {
  if (!ALLOWED_GIT_REMOTE_ACTIONS.has(action)) {
    return {
      ok: false,
      reason: `Unsupported git_remote action: "${action}". Allowed actions: fetch, pull, push.`,
    };
  }
  if (!Array.isArray(rawArgs)) {
    return {
      ok: false,
      reason: "Invalid arguments: args must be a string array.",
    };
  }
  if (rawArgs.some((item) => typeof item !== "string" || item.length === 0)) {
    return {
      ok: false,
      reason: "Invalid arguments: every item in args must be a non-empty string.",
    };
  }

  for (const arg of rawArgs) {
    if (
      arg === "-c" ||
      arg === "--config-env" ||
      arg === "--upload-pack" ||
      arg === "--receive-pack" ||
      arg === "--exec" ||
      arg.startsWith("--upload-pack=") ||
      arg.startsWith("--receive-pack=") ||
      arg.startsWith("--exec=") ||
      arg.startsWith("--config-env=")
    ) {
      return { ok: false, reason: `Blocked git option: "${arg}".` };
    }
  }

  if (action === "push") {
    let isForce = false;
    let isDelete = false;
    const positionals = [];

    for (const arg of rawArgs) {
      if (arg === "--mirror") {
        return { ok: false, reason: "Blocked git push --mirror for safety." };
      }
      if (
        arg === "--force" ||
        arg === "-f" ||
        arg === "--force-with-lease" ||
        arg.startsWith("--force-with-lease=") ||
        arg === "--force-if-includes"
      ) {
        isForce = true;
        continue;
      }
      if (arg === "--delete" || arg === "-d") {
        isDelete = true;
        continue;
      }
      if (arg.startsWith("-")) continue;
      if (arg.startsWith("+")) isForce = true;
      positionals.push(arg);
    }

    const refspecs = positionals.slice(1);
    if (
      (isDelete && refspecs.some((ref) => isProtectedBranchRef(ref))) ||
      refspecs.some(
        (ref) => isColonDeleteRefspec(ref) && isProtectedBranchRef(ref),
      )
    ) {
      return {
        ok: false,
        reason: "Blocked deleting protected branch (main/master).",
      };
    }
    if (isForce) {
      if (refspecs.length === 0) {
        return {
          ok: false,
          reason:
            "Force push requires an explicit non-protected branch refspec (main/master are blocked).",
        };
      }
      if (refspecs.some((ref) => isProtectedBranchRef(ref))) {
        return {
          ok: false,
          reason: "Blocked force push to protected branch (main/master).",
        };
      }
    }
    return { ok: true, gitArgs: ["push", ...rawArgs] };
  }

  if (action === "pull") {
    const hasStrategy = rawArgs.some(
      (arg) =>
        arg === "--ff-only" ||
        arg === "--rebase" ||
        arg.startsWith("--rebase=") ||
        arg === "--no-rebase",
    );
    return {
      ok: true,
      gitArgs: hasStrategy
        ? ["pull", ...rawArgs]
        : ["pull", "--ff-only", ...rawArgs],
    };
  }

  return { ok: true, gitArgs: ["fetch", ...rawArgs] };
}

export function stripAnsi(text) {
  return text.replace(
    // eslint-disable-next-line no-control-regex
    /\u001B\[[0-9;?]*[ -/]*[@-~]/g,
    "",
  );
}

export function formatOutput(
  text,
  { maxChars = DEFAULT_MAX_CHARS, tailLines } = {},
) {
  let cleaned = stripAnsi(text ?? "");
  if (Number.isInteger(tailLines) && tailLines > 0) {
    const lines = cleaned.split(/\r?\n/);
    if (lines.length > tailLines) {
      cleaned = `[... omitted ${lines.length - tailLines} earlier lines ...]\n${lines
        .slice(-tailLines)
        .join("\n")}`;
    }
  }
  const limit = Math.min(
    Math.max(Number(maxChars) || DEFAULT_MAX_CHARS, 1000),
    HARD_MAX_CHARS,
  );
  if (cleaned.length > limit) {
    const omitted = cleaned.length - limit;
    return `${cleaned.slice(0, limit)}\n\n[... output truncated: ${omitted} more characters omitted ...]`;
  }
  return cleaned;
}

const TOOLS = [
  {
    name: "git_remote",
    description:
      "Run a controlled host git remote sync command (fetch, pull, or push) using local macOS Keychain / SSH credentials so sandboxed agents can push local commits cleanly. Blocks force-pushing or deleting main/master (including colon refspecs like :main).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["action", "cwd"],
      properties: {
        action: {
          type: "string",
          enum: ["fetch", "pull", "push"],
          description: "Remote git sync action to perform.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          default: [],
          description:
            'Additional arguments passed after the action, e.g. ["-u", "origin", "feat/my-branch"].',
        },
        cwd: {
          type: "string",
          description: "Absolute path to the local git repository working directory.",
        },
        max_chars: {
          type: "integer",
          minimum: 1000,
          maximum: HARD_MAX_CHARS,
          default: DEFAULT_MAX_CHARS,
        },
      },
    },
  },
  {
    name: "github_api_read",
    description:
      "Perform read-only GitHub REST (GET) or GraphQL (query) requests using Node.js built-in fetch (in-process TLS, immune to macOS Seatbelt trustd/OSStatus -26276 errors). Reads credentials automatically from GH_TOKEN, GITHUB_TOKEN, ~/.config/gh/hosts.yml, macOS Keychain, or git credential fill. Ideal for Actions job logs (with tail_lines), PR status/checks, releases, and read-only GraphQL queries.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        protocol: {
          type: "string",
          enum: ["rest", "graphql"],
          default: "rest",
          description: 'API protocol: "rest" (default, GET only) or "graphql" (query only).',
        },
        path: {
          type: "string",
          description:
            'GitHub REST API path starting with "/", e.g. "/repos/owner/repo/actions/jobs/123/logs".',
        },
        query: {
          type: "object",
          description: "Optional query string parameters for REST GET requests.",
        },
        graphql_query: {
          type: "string",
          description: "Read-only GraphQL query string (mutations are rejected).",
        },
        variables: {
          type: "object",
          description: "Optional GraphQL variables object.",
        },
        tail_lines: {
          type: "integer",
          minimum: 10,
          maximum: 1000,
          description:
            "Optional: keep only the last N lines of text output (recommended for Actions job logs).",
        },
        max_chars: {
          type: "integer",
          minimum: 1000,
          maximum: HARD_MAX_CHARS,
          default: DEFAULT_MAX_CHARS,
          description: "Maximum characters to return before truncating.",
        },
      },
    },
  },
  {
    name: "github_api_write",
    description:
      "Perform mutating GitHub REST (POST/PUT/PATCH/DELETE) or GraphQL (mutation) requests using Node.js built-in fetch (in-process TLS, immune to macOS Seatbelt trustd/OSStatus -26276 errors). Use for opening PRs (POST /repos/{owner}/{repo}/pulls), merging PRs, creating releases, dispatching workflows, or GraphQL mutations.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        protocol: {
          type: "string",
          enum: ["rest", "graphql"],
          default: "rest",
          description: 'API protocol: "rest" (default) or "graphql".',
        },
        method: {
          type: "string",
          enum: ["POST", "PUT", "PATCH", "DELETE"],
          default: "POST",
          description: "HTTP method for REST write requests.",
        },
        path: {
          type: "string",
          description:
            'GitHub REST API path starting with "/", e.g. "/repos/owner/repo/pulls".',
        },
        query: {
          type: "object",
          description: "Optional query string parameters for REST requests.",
        },
        body: {
          description: "Optional JSON body for REST write requests.",
        },
        graphql_query: {
          type: "string",
          description: "GraphQL mutation string (when protocol=graphql).",
        },
        variables: {
          type: "object",
          description: "Optional GraphQL variables object.",
        },
        max_chars: {
          type: "integer",
          minimum: 1000,
          maximum: HARD_MAX_CHARS,
          default: DEFAULT_MAX_CHARS,
          description: "Maximum characters to return before truncating.",
        },
      },
    },
  },
];

function runBinary(binary, args, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      {
        cwd: cwd || process.cwd(),
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          NO_COLOR: "1",
          CLICOLOR: "0",
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, code: 0, stdout, stderr });
          return;
        }
        resolve({
          ok: false,
          code: typeof error.code === "number" ? error.code : 1,
          stdout: stdout || "",
          stderr: stderr || error.message,
        });
      },
    );
  });
}

async function runGitHubApi(argsObj = {}, mode = "read") {
  const validation = validateGitHubApiArgs(argsObj, mode);
  if (!validation.ok) {
    return {
      isError: true,
      content: [{ type: "text", text: validation.reason }],
    };
  }

  const token = resolveGitHubToken();
  if (!token) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "No GitHub token found. Set GH_TOKEN/GITHUB_TOKEN, authenticate via gh (Keychain or ~/.config/gh/hosts.yml), or configure git credentials for github.com.",
        },
      ],
    };
  }

  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "user-agent": `${SERVER_INFO.name}/${SERVER_INFO.version}`,
    "x-github-api-version": "2022-11-28",
  };
  let body;
  if (validation.body !== undefined && validation.method !== "GET") {
    headers["content-type"] = "application/json";
    body =
      typeof validation.body === "string"
        ? validation.body
        : JSON.stringify(validation.body);
  }

  try {
    let response = await fetch(validation.url, {
      method: validation.method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });

    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.get("location")
    ) {
      const location = response.headers.get("location");
      if (!isTrustedRedirectUrl(location)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Blocked redirect to untrusted host (${response.status}).`,
            },
          ],
        };
      }
      // Follow single trusted redirect (e.g. Actions job logs) without Authorization header
      response = await fetch(location, {
        method: "GET",
        headers: { "user-agent": `${SERVER_INFO.name}/${SERVER_INFO.version}` },
        redirect: "manual",
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
    }

    const rawText = await response.text();
    let displayText = rawText;
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("application/json") && rawText) {
      try {
        displayText = JSON.stringify(JSON.parse(rawText), null, 2);
      } catch {
        displayText = rawText;
      }
    }

    const formatted = formatOutput(displayText, {
      maxChars: argsObj?.max_chars,
      tailLines: argsObj?.tail_lines,
    });

    return {
      isError: !response.ok,
      content: [
        {
          type: "text",
          text: `HTTP ${response.status}\n${formatted || "(empty response)"}`,
        },
      ],
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `GitHub API request failed: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
}

export async function handleToolCall(name, argsObj = {}) {
  if (name === "github_api_read") {
    return runGitHubApi(argsObj, "read");
  }

  if (name === "github_api_write") {
    return runGitHubApi(argsObj, "write");
  }

  if (name === "git_remote") {
    const cwd =
      typeof argsObj?.cwd === "string" && argsObj.cwd.trim()
        ? argsObj.cwd.trim()
        : undefined;
    if (!cwd) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Invalid arguments: cwd is required for git_remote.",
          },
        ],
      };
    }
    const validation = validateGitRemoteArgs(
      argsObj?.action,
      argsObj?.args ?? [],
    );
    if (!validation.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: validation.reason }],
      };
    }
    const result = await runBinary(resolveGitBinary(), validation.gitArgs, {
      cwd,
    });
    const maxChars = argsObj?.max_chars;
    const combined = [
      result.stdout ? formatOutput(result.stdout, { maxChars }) : "",
      result.stderr
        ? `[stderr]\n${formatOutput(result.stderr, { maxChars: 8000 })}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return {
      isError: !result.ok,
      content: [
        {
          type: "text",
          text:
            combined ||
            (result.ok ? "(no output)" : `git exited with code ${result.code}`),
        },
      ],
    };
  }

  return {
    isError: true,
    content: [{ type: "text", text: `Unknown tool: ${name}` }],
  };
}

export async function handleRpcMessage(message) {
  if (!message || typeof message !== "object") return null;
  const { id, method, params } = message;

  if (method === "notifications/initialized" || id === undefined) {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS },
    };
  }

  if (method === "tools/call") {
    const result = await handleToolCall(params?.name, params?.arguments);
    return {
      jsonrpc: "2.0",
      id,
      result,
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}

function startStdioServer() {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const request = JSON.parse(trimmed);
      const response = await handleRpcMessage(request);
      if (response) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch (error) {
      const failure = {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: error instanceof Error ? error.message : "Parse error",
        },
      };
      process.stdout.write(`${JSON.stringify(failure)}\n`);
    }
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  startStdioServer();
}
