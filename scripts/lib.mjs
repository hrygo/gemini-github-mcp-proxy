import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Gemini may resolve @-mentions against installed apps first. A connector name
// that starts with an existing app (e.g. GitHub) can be shadowed, so keep the
// name a unique single token.
export const CONNECTOR_NAME = "GitHubDevMCP";

export function configPath() {
  if (process.env.GEMINI_GITHUB_MCP_CONFIG_DIR) {
    return join(process.env.GEMINI_GITHUB_MCP_CONFIG_DIR, "config.json");
  }
  if (process.platform === "darwin") {
    return join(
      homedir(),
      "Library",
      "Application Support",
      "gemini-github-mcp-proxy",
      "config.json",
    );
  }
  if (process.platform === "win32") {
    return join(
      process.env.APPDATA || join(homedir(), "AppData", "Roaming"),
      "gemini-github-mcp-proxy",
      "config.json",
    );
  }
  return join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "gemini-github-mcp-proxy",
    "config.json",
  );
}

export function normalizeBaseUrl(input) {
  const url = new URL(input);
  const isLocal =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]";
  if (url.protocol !== "https:" && !isLocal) {
    throw new Error("MCP URL 必须使用 HTTPS；仅本机开发可使用 HTTP。");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("MCP URL 不能包含用户名、密码、查询参数或片段。");
  }
  const normalizedPath =
    url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
  const isValidMcpPath =
    normalizedPath === "/" ||
    normalizedPath === "/mcp" ||
    /^\/mcp\/(?:all|readonly|insiders|all\/readonly|all\/insiders|readonly\/insiders|all\/readonly\/insiders|x\/[a-z0-9_]+(?:\/(?:readonly|insiders)){0,2})$/.test(
      normalizedPath,
    );
  if (!isValidMcpPath) {
    throw new Error(
      "MCP URL 只支持 Worker 根路径、/mcp 或合法 Profile 路径（如 /mcp/all、/mcp/readonly、/mcp/x/<toolset>）。",
    );
  }
  return url.origin;
}

export async function readConfig() {
  try {
    return JSON.parse(await readFile(configPath(), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

export async function writeConfig(config) {
  const path = configPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
}

export function findWorkersDevUrl(output) {
  const matches = output.match(/https:\/\/[^\s"'<>]+\.workers\.dev(?:\/[^\s"'<>]*)?/g);
  return matches?.at(-1)?.replace(/[),.;]+$/, "") ?? null;
}

export function extractJsonObject(output) {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(output.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function sanitizeGitHubPat(input) {
  let value = String(input ?? "").trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  if (/^bearer\s+/i.test(value)) {
    value = value.replace(/^bearer\s+/i, "").trim();
  }
  return value;
}

export function isSubdomainSetupError(output) {
  const text = String(output ?? "").toLowerCase();
  return (
    text.includes("workers.dev") &&
    (text.includes("subdomain") || text.includes("register"))
  );
}

export const DEFAULT_TOOLSETS = "default,actions,projects,labels";

export const KNOWN_TOOLSETS = new Set([
  "default",
  "all",
  "actions",
  "code_quality",
  "code_security",
  "copilot",
  "copilot_automations",
  "copilot_issue_intents",
  "copilot_spaces",
  "dependabot",
  "discussions",
  "gists",
  "git",
  "github_support_docs_search",
  "governance",
  "issues",
  "labels",
  "notifications",
  "orgs",
  "projects",
  "pull_requests",
  "repos",
  "secret_protection",
  "security_advisories",
  "stargazers",
  "users",
]);

export function normalizeToolsetSelection(input) {
  if (input === undefined || input === null || input.trim() === "") return null;
  const items = [
    ...new Set(
      input
        .split(",")
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (items.length === 0) return null;
  const invalid = items.filter((item) => !KNOWN_TOOLSETS.has(item));
  if (invalid.length > 0) {
    throw new Error(
      `未知 toolset：${invalid.join(", ")}。可选值包括：default, all, actions, projects, discussions, gists, labels, git, governance, notifications, code_security, dependabot 等。`,
    );
  }
  if (items.includes("all")) return "all";
  return items.join(",");
}

export function normalizeToolSelection(input) {
  if (input === undefined || input === null || input.trim() === "") return null;
  if (input.trim().toLowerCase() === "all") return null;

  const tools = [
    ...new Set(
      input
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  if (tools.length === 0) return null;
  if (tools.some((tool) => !/^[A-Za-z0-9_-]+$/.test(tool))) {
    throw new Error("UPSTREAM_TOOLS 只能包含逗号分隔的工具名。");
  }
  return tools.join(",");
}

export function parseSetupOptions(rawArgs) {
  const options = {
    help: false,
    rotate: false,
    pinOnly: false,
    tools: undefined,
    toolsets: undefined,
    readonly: undefined,
    insiders: undefined,
  };

  for (let index = 0; index < rawArgs.length; index += 1) {
    const value = rawArgs[index];
    if (value === "--help" || value === "-h") {
      options.help = true;
      continue;
    }
    if (value === "--rotate") {
      options.rotate = true;
      continue;
    }
    if (value === "--pin-only") {
      options.pinOnly = true;
      continue;
    }
    if (value === "--readonly") {
      options.readonly = true;
      continue;
    }
    if (value === "--no-readonly") {
      options.readonly = false;
      continue;
    }
    if (value === "--insiders") {
      options.insiders = true;
      continue;
    }
    if (value === "--no-insiders") {
      options.insiders = false;
      continue;
    }
    if (value === "--tools" || value.startsWith("--tools=")) {
      if (options.tools !== undefined) {
        throw new Error("--tools 只能指定一次。");
      }
      const inline = value.startsWith("--tools=");
      const selected = inline ? value.slice("--tools=".length) : rawArgs[index + 1];
      if (
        selected === undefined ||
        selected.trim() === "" ||
        (!inline && selected.startsWith("--"))
      ) {
        throw new Error("--tools 缺少参数值。使用 --tools all 或逗号分隔的工具名。");
      }
      options.tools = selected;
      if (!inline) index += 1;
      continue;
    }
    if (value === "--toolsets" || value.startsWith("--toolsets=")) {
      if (options.toolsets !== undefined) {
        throw new Error("--toolsets 只能指定一次。");
      }
      const inline = value.startsWith("--toolsets=");
      const selected = inline
        ? value.slice("--toolsets=".length)
        : rawArgs[index + 1];
      if (
        selected === undefined ||
        selected.trim() === "" ||
        (!inline && selected.startsWith("--"))
      ) {
        throw new Error(
          "--toolsets 缺少参数值。使用 --toolsets all、default 或逗号分隔的 toolset 列表（如 default,actions,projects,labels）。",
        );
      }
      options.toolsets = selected;
      if (!inline) index += 1;
      continue;
    }
    throw new Error(`未知参数：${value}。运行 gemini-github-mcp setup --help 查看用法。`);
  }

  const hasUpstreamFlags =
    options.tools !== undefined ||
    options.toolsets !== undefined ||
    options.readonly !== undefined ||
    options.insiders !== undefined;

  if (options.pinOnly && options.rotate) {
    throw new Error("--pin-only 不能与 --rotate 同时使用。");
  }
  if (options.pinOnly && hasUpstreamFlags) {
    throw new Error("--pin-only 不能与 --tools / --toolsets / --readonly / --insiders 同时使用。");
  }

  return options;
}

export function parseClientOptions(rawArgs) {
  const options = {
    help: false,
    url: undefined,
    redirectUri: undefined,
    name: "Gemini GitHub MCP",
  };

  for (let index = 0; index < rawArgs.length; index += 1) {
    const value = rawArgs[index];
    if (value === "--help" || value === "-h") {
      options.help = true;
      continue;
    }
    const fields = [
      ["--url", "url", "缺少 Worker 地址。"],
      ["--redirect-uri", "redirectUri", "缺少 Gemini 回调地址。"],
      ["--name", "name", "缺少客户端名称。"],
    ];
    const field = fields.find(
      ([flag]) => value === flag || value.startsWith(`${flag}=`),
    );
    if (!field) {
      throw new Error(
        `未知参数：${value}。运行 gemini-github-mcp client --help 查看用法。`,
      );
    }
    const [flag, key, missingMessage] = field;
    if (options[key] !== undefined && key !== "name") {
      throw new Error(`${flag} 只能指定一次。`);
    }
    const inline = value.startsWith(`${flag}=`);
    const selected = inline
      ? value.slice(flag.length + 1)
      : rawArgs[index + 1];
    if (
      selected === undefined ||
      selected.trim() === "" ||
      (!inline && selected.startsWith("--"))
    ) {
      throw new Error(`${flag} ${missingMessage}`);
    }
    options[key] = selected.trim();
    if (!inline) index += 1;
  }

  if (!options.help && !options.redirectUri) {
    throw new Error(
      "缺少 --redirect-uri。请从 Gemini 的“连接到 MCP 服务器”弹窗复制重定向 URI。",
    );
  }

  return options;
}

export function parseVerifyOptions(rawArgs) {
  const options = {
    help: false,
    url: undefined,
  };

  for (let index = 0; index < rawArgs.length; index += 1) {
    const value = rawArgs[index];
    if (value === "--help" || value === "-h") {
      options.help = true;
      continue;
    }
    if (value === "--url" || value.startsWith("--url=")) {
      if (options.url !== undefined) {
        throw new Error("--url 只能指定一次。");
      }
      const inline = value.startsWith("--url=");
      const selected = inline ? value.slice("--url=".length) : rawArgs[index + 1];
      if (
        selected === undefined ||
        selected.trim() === "" ||
        (!inline && selected.startsWith("--"))
      ) {
        throw new Error(
          "--url 缺少参数值。示例：--url https://<worker>.<subdomain>.workers.dev",
        );
      }
      options.url = selected.trim();
      if (!inline) index += 1;
      continue;
    }
    throw new Error(`未知参数：${value}。运行 gemini-github-mcp verify --help 查看用法。`);
  }

  return options;
}
