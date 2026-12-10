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
const DEFAULT_TIMEOUT_MS = 25_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 300_000;

export function resolveTimeoutMs(env = process.env) {
  const raw = Number.parseInt(String(env?.GH_LOCAL_TIMEOUT_MS ?? "").trim(), 10);
  if (!Number.isFinite(raw)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, raw));
}
const GITHUB_API_ORIGIN = "https://api.github.com";

const ALLOWED_GIT_REMOTE_ACTIONS = new Set(["fetch", "pull", "push"]);
const ALLOWED_GIT_SYNC_SAFE_ACTIONS = new Set(["pull", "push"]);
const PROTECTED_BRANCHES = new Set(["main", "master"]);
const ALLOWED_WRITE_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ALLOWED_SAFE_WRITE_REST_RULES = {
  POST: [
    /^\/repos\/[^/]+\/[^/]+\/pulls$/,
    /^\/repos\/[^/]+\/[^/]+\/issues$/,
    /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/,
    /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/labels$/,
    /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/assignees$/,
    /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/reactions$/,
    /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/\d+\/reactions$/,
    /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/comments$/,
    /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews$/,
    /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/requested_reviewers$/,
    /^\/repos\/[^/]+\/[^/]+\/labels$/,
  ],
  PATCH: [
    /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/,
    /^\/repos\/[^/]+\/[^/]+\/issues\/\d+$/,
    /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/,
    /^\/repos\/[^/]+\/[^/]+\/pulls\/comments\/\d+$/,
  ],
};

export function isStrictConfirm(env = process.env) {
  const raw = String(env?.GH_LOCAL_STRICT_CONFIRM ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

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

const KEYRING_BASE64_PREFIX = "go-keyring-base64:";

// gh stores the token in macOS Keychain as `go-keyring-base64:<base64>`;
// returning that raw string makes every API call fail with 401.
export function decodeGhKeychainValue(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (!raw.startsWith(KEYRING_BASE64_PREFIX)) return raw;
  const encoded = raw.slice(KEYRING_BASE64_PREFIX.length).trim();
  if (!encoded) return null;
  const decoded = Buffer.from(encoded, "base64").toString("utf8").trim();
  if (!decoded || !/^[\x21-\x7e]+$/.test(decoded)) return null;
  return decoded;
}

function readTokenFile(file) {
  try {
    if (!existsSync(file)) return null;
    const token = readFileSync(file, "utf8").trim();
    return token || null;
  } catch {
    return null;
  }
}

// Fallback for hosts whose sandbox blocks `security`/Keychain access: a plain
// 0600 token file keeps github_api_read working there.
export function readConfiguredTokenFile(env = process.env) {
  const explicit = env.GH_TOKEN_FILE?.trim();
  if (explicit) {
    const token = readTokenFile(explicit);
    if (token) return token;
  }
  const configDir =
    env.GH_CONFIG_DIR?.trim() || join(homedir(), ".config", "gh");
  return readTokenFile(join(configDir, "token"));
}

let keychainProbeFailed = false;

function readMacOsKeychainGhToken() {
  if (process.platform !== "darwin" || keychainProbeFailed) return null;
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
    return decodeGhKeychainValue(token);
  } catch {
    // Sandboxed hosts deny the Keychain lookup; skip it for later calls too.
    keychainProbeFailed = true;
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

export function resolveGitHubToken(env = process.env, options = {}) {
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
      // Fall through to Keychain / token file / git credential fallback
    }
  }

  const fromKeychain = Object.prototype.hasOwnProperty.call(
    options,
    "keychainToken",
  )
    ? options.keychainToken
    : readMacOsKeychainGhToken();
  if (fromKeychain) return fromKeychain;

  const fromFile = readConfiguredTokenFile(env);
  if (fromFile) return fromFile;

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
  if (mode !== "read" && mode !== "safe_write" && mode !== "write") {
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
    if (mode === "safe_write") {
      return {
        ok: false,
        reason:
          "GraphQL is not allowed in github_api_safe_write. Use github_api_write for GraphQL mutations.",
      };
    }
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

  if (mode === "safe_write" && !ALLOWED_SAFE_WRITE_REST_RULES[method]) {
    return {
      ok: false,
      reason: `Blocked HTTP method "${method}" in github_api_safe_write. Only allowlisted POST and PATCH are permitted; use github_api_write instead.`,
    };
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

  if (mode === "safe_write") {
    const patterns = ALLOWED_SAFE_WRITE_REST_RULES[method] ?? [];
    if (!patterns.some((pattern) => pattern.test(url.pathname))) {
      return {
        ok: false,
        reason: `${method} "${url.pathname}" is not in the safe reversible collaboration allowlist for github_api_safe_write. Use github_api_write instead.`,
      };
    }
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
    body: mode === "write" || mode === "safe_write" ? argsObj?.body : undefined,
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

function validateGitArgsBase(rawArgs = []) {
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
  return { ok: true };
}

export function validateGitFetchArgs(rawArgs = []) {
  const base = validateGitArgsBase(rawArgs);
  if (!base.ok) return base;
  return { ok: true, gitArgs: ["fetch", ...rawArgs] };
}

export function validateGitSyncSafeArgs(action, rawArgs = []) {
  if (!ALLOWED_GIT_SYNC_SAFE_ACTIONS.has(action)) {
    return {
      ok: false,
      reason: `Unsupported git_sync_safe action: "${action}". Allowed actions: pull, push.`,
    };
  }
  const base = validateGitArgsBase(rawArgs);
  if (!base.ok) return base;

  if (action === "pull") {
    for (const arg of rawArgs) {
      if (
        arg === "--rebase" ||
        arg.startsWith("--rebase=") ||
        arg === "--no-rebase" ||
        arg === "--no-ff" ||
        arg === "--force" ||
        arg === "-f" ||
        arg === "--allow-unrelated-histories" ||
        arg === "--strategy" ||
        arg.startsWith("--strategy=") ||
        arg === "-s" ||
        arg === "-X" ||
        arg === "--strategy-option" ||
        arg.startsWith("--strategy-option=")
      ) {
        return {
          ok: false,
          reason: `Blocked non-fast-forward pull option "${arg}" in git_sync_safe. Use git_remote_destructive instead.`,
        };
      }
    }
    const hasFfOnly = rawArgs.includes("--ff-only");
    return {
      ok: true,
      gitArgs: hasFfOnly ? ["pull", ...rawArgs] : ["pull", "--ff-only", ...rawArgs],
    };
  }

  // action === "push": additive-only push to explicit non-protected branch
  const positionals = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (
      arg === "--mirror" ||
      arg === "--force" ||
      arg === "-f" ||
      arg === "--force-with-lease" ||
      arg.startsWith("--force-with-lease=") ||
      arg === "--force-if-includes" ||
      arg === "--delete" ||
      arg === "-d" ||
      arg === "--prune" ||
      arg === "--all"
    ) {
      return {
        ok: false,
        reason: `Blocked destructive or broad push option "${arg}" in git_sync_safe. Use git_remote_destructive instead.`,
      };
    }
    if (arg === "-o" || arg === "--push-option") {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (arg.startsWith("+")) {
      return {
        ok: false,
        reason: `Blocked force refspec "${arg}" in git_sync_safe. Use git_remote_destructive instead.`,
      };
    }
    if (isColonDeleteRefspec(arg)) {
      return {
        ok: false,
        reason: `Blocked branch deletion refspec "${arg}" in git_sync_safe. Use git_remote_destructive instead.`,
      };
    }
    positionals.push(arg);
  }

  const refspecs = positionals.slice(1);
  if (positionals.length < 2 || refspecs.length === 0) {
    return {
      ok: false,
      reason:
        'git_sync_safe push requires an explicit remote and non-protected branch refspec (e.g. ["-u", "origin", "feat/my-branch"]).',
    };
  }
  if (refspecs.some((ref) => isProtectedBranchRef(ref))) {
    return {
      ok: false,
      reason:
        "Blocked pushing directly to protected branch (main/master) in git_sync_safe. Push a feature branch or use git_remote_destructive if intentional.",
    };
  }

  return { ok: true, gitArgs: ["push", ...rawArgs] };
}

export function validateGitRemoteArgs(action, rawArgs = []) {
  if (!ALLOWED_GIT_REMOTE_ACTIONS.has(action)) {
    return {
      ok: false,
      reason: `Unsupported git_remote action: "${action}". Allowed actions: fetch, pull, push.`,
    };
  }
  const base = validateGitArgsBase(rawArgs);
  if (!base.ok) return base;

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

export function buildTools(env = process.env) {
  const strictConfirm = isStrictConfirm(env);
  return [
    {
      name: "git_fetch",
      description:
        "Read-only host git fetch using local macOS Keychain / SSH credentials. Updates remote-tracking references without modifying the working tree or remote repository.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: {
        type: "object",
        required: ["cwd"],
        properties: {
          args: {
            type: "array",
            items: { type: "string" },
            default: [],
            description:
              'Additional arguments passed to git fetch, e.g. ["origin"] or ["--all", "--prune"].',
          },
          cwd: {
            type: "string",
            description:
              "Absolute path to the local git repository working directory.",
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
      name: "git_sync_safe",
      description:
        "Additive-only host git pull (--ff-only) and non-force git push to explicit non-protected feature/docs branches using local Keychain / SSH credentials. Hard-blocks force push, branch deletion, rebase/merge pulls, and direct pushes to main/master.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: strictConfirm,
        idempotentHint: false,
      },
      inputSchema: {
        type: "object",
        required: ["action", "cwd"],
        properties: {
          action: {
            type: "string",
            enum: ["pull", "push"],
            description: "Safe additive git sync action to perform.",
          },
          args: {
            type: "array",
            items: { type: "string" },
            default: [],
            description:
              'Arguments passed after the action. For push, an explicit remote and non-protected branch refspec are required, e.g. ["-u", "origin", "feat/my-branch"].',
          },
          cwd: {
            type: "string",
            description:
              "Absolute path to the local git repository working directory.",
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
      name: "git_remote_destructive",
      description:
        "Controlled host git remote command for authorized git operations (e.g. --force-with-lease on feature branches, deleting remote feature branches, rebase pulls, or intentional pushes to main). Still blocks force-pushing or deleting main/master (including colon refspecs like :main) and --mirror.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: strictConfirm,
        idempotentHint: false,
      },
      inputSchema: {
        type: "object",
        required: ["action", "cwd"],
        properties: {
          action: {
            type: "string",
            enum: ["pull", "push"],
            description: "High-impact remote git action to perform.",
          },
          args: {
            type: "array",
            items: { type: "string" },
            default: [],
            description:
              'Arguments passed after the action, e.g. ["--force-with-lease", "origin", "feat/my-branch"].',
          },
          cwd: {
            type: "string",
            description:
              "Absolute path to the local git repository working directory.",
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
            description:
              'API protocol: "rest" (default, GET only) or "graphql" (query only).',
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
      name: "github_api_safe_write",
      description:
        "Perform low-risk, reversible GitHub collaboration REST POST/PATCH requests on an explicit allowlist (create/update PRs & Issues, post/edit comments, submit PR reviews, manage labels/assignees/reviewers/reactions). Rejects DELETE/PUT, merges, releases, workflow dispatches, repo settings, and GraphQL mutations.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: strictConfirm,
        idempotentHint: false,
      },
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          method: {
            type: "string",
            enum: ["POST", "PATCH"],
            default: "POST",
            description: 'HTTP method: "POST" (create/add) or "PATCH" (reversible update).',
          },
          path: {
            type: "string",
            description:
              'Allowlisted GitHub REST path starting with "/", e.g. "/repos/owner/repo/pulls", "/repos/owner/repo/pulls/1", or "/repos/owner/repo/issues/1/comments".',
          },
          query: {
            type: "object",
            description: "Optional query string parameters for REST requests.",
          },
          body: {
            description: "JSON body for the low-risk REST POST/PATCH request.",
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
        "Perform mutating GitHub REST (POST/PUT/PATCH/DELETE) or GraphQL (mutation) requests using Node.js built-in fetch (in-process TLS, immune to macOS Seatbelt trustd/OSStatus -26276 errors). Use for merging PRs, creating releases, dispatching workflows, editing/deleting resources, or GraphQL mutations.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: strictConfirm,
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
              'GitHub REST API path starting with "/", e.g. "/repos/owner/repo/pulls/1/merge".',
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
}

const MAX_JSON_PRETTY_CHARS = 512_000;
const TOKEN_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedProcessToken = { value: null, expiresAt: 0 };

function resolveCachedProcessToken() {
  if (cachedProcessToken.value && Date.now() < cachedProcessToken.expiresAt) {
    return cachedProcessToken.value;
  }
  const token = resolveGitHubToken();
  if (token) {
    cachedProcessToken = {
      value: token,
      expiresAt: Date.now() + TOKEN_CACHE_TTL_MS,
    };
  }
  return token;
}

export function runBinary(binary, args, { cwd, timeoutMs = resolveTimeoutMs() } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let hardTimer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(result);
    };

    const child = execFile(
      binary,
      args,
      {
        cwd: cwd || process.cwd(),
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_SSH_COMMAND:
            process.env.GIT_SSH_COMMAND ||
            "ssh -o BatchMode=yes -o ConnectTimeout=10",
          SSH_ASKPASS_REQUIRE: "never",
          GCM_INTERACTIVE: "never",
          NO_COLOR: "1",
          CLICOLOR: "0",
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          finish({ ok: true, code: 0, stdout, stderr });
          return;
        }
        const timedOut = Boolean(error.killed);
        const timeoutNote = timedOut
          ? `\n[gh-local] Command timed out after ${timeoutMs}ms. Check network/SSH/pre-push hooks, increase GH_LOCAL_TIMEOUT_MS, or run git push in a local terminal.`
          : "";
        finish({
          ok: false,
          code: typeof error.code === "number" ? error.code : 1,
          stdout: stdout || "",
          stderr: `${stderr || error.message}${timeoutNote}`.trim(),
        });
      },
    );

    // Guarantee resolution even if a grandchild (e.g. git hook/ssh) keeps stdio open after SIGTERM.
    hardTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore if already exited
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish({
        ok: false,
        code: 1,
        stdout: "",
        stderr: `[gh-local] Command force-terminated after ${timeoutMs}ms (grandchild kept pipes open). Check network/SSH/pre-push hooks, increase GH_LOCAL_TIMEOUT_MS, or run git push in a local terminal.`,
      });
    }, timeoutMs + 1_500);
    hardTimer.unref?.();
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

  const token = resolveCachedProcessToken();
  if (!token) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "No GitHub token found. Set GH_TOKEN/GITHUB_TOKEN, write the token to ~/.config/gh/token (or GH_TOKEN_FILE), authenticate via gh (Keychain or ~/.config/gh/hosts.yml), or configure git credentials for github.com.",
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
      signal: AbortSignal.timeout(resolveTimeoutMs()),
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
        signal: AbortSignal.timeout(resolveTimeoutMs()),
      });
    }

    if (response.status === 401) {
      cachedProcessToken = { value: null, expiresAt: 0 };
    }

    const rawText = await response.text();
    let displayText = rawText;
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (
      contentType.includes("application/json") &&
      rawText &&
      rawText.length <= MAX_JSON_PRETTY_CHARS
    ) {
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

async function runValidatedGit(toolName, argsObj, validation) {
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
          text: `Invalid arguments: cwd is required for ${toolName}.`,
        },
      ],
    };
  }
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

export async function handleToolCall(name, argsObj = {}) {
  if (name === "github_api_read") {
    return runGitHubApi(argsObj, "read");
  }

  if (name === "github_api_safe_write") {
    return runGitHubApi(argsObj, "safe_write");
  }

  if (name === "github_api_write") {
    return runGitHubApi(argsObj, "write");
  }

  if (name === "git_fetch") {
    return runValidatedGit(
      "git_fetch",
      argsObj,
      validateGitFetchArgs(argsObj?.args ?? []),
    );
  }

  if (name === "git_sync_safe") {
    return runValidatedGit(
      "git_sync_safe",
      argsObj,
      validateGitSyncSafeArgs(argsObj?.action, argsObj?.args ?? []),
    );
  }

  if (name === "git_remote_destructive") {
    return runValidatedGit(
      "git_remote_destructive",
      argsObj,
      validateGitRemoteArgs(argsObj?.action, argsObj?.args ?? []),
    );
  }

  return {
    isError: true,
    content: [{ type: "text", text: `Unknown tool: ${name}` }],
  };
}

export async function handleRpcMessage(message, env = process.env) {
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
      result: { tools: buildTools(env) },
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
