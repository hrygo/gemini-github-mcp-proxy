#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONNECTOR_NAME, configPath, readConfig } from "./lib.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const scripts = {
  setup: "setup.mjs",
  verify: "verify.mjs",
  client: "client.mjs",
  "local-mcp": "gh-local-mcp.mjs",
};

function help() {
  console.log(`
Gemini GitHub MCP Proxy

用法：
  gemini-github-mcp setup                         一键部署（默认开启 default,actions,projects,labels）
  gemini-github-mcp setup --toolsets all          启用全部上游 GitHub MCP toolsets（不重置 PIN）
  gemini-github-mcp setup --toolsets default,actions
                                                  自定义上游 toolsets（不重置 PIN）
  gemini-github-mcp setup --tools tool_a,tool_b   按单工具名精细过滤（不重置 PIN）
  gemini-github-mcp setup --readonly / --insiders 开启只读或 Insiders 上游能力（不重置 PIN）
  gemini-github-mcp setup --pin-only              仅轮换授权 PIN（保留 PAT、签名密钥与现有连接）
  gemini-github-mcp setup --rotate                轮换 PAT、PIN 与签名密钥并重新部署
  gemini-github-mcp local-mcp                     启动零依赖本机 stdio MCP（git_remote + github_api_read/write）
  gemini-github-mcp login                         登录或切换 Cloudflare 账号（使用内置 Wrangler）
  gemini-github-mcp verify                        验收当前部署（含多路径 Profile）
  gemini-github-mcp verify --url https://<worker>.workers.dev
  gemini-github-mcp client --redirect-uri <uri>   DCR 失败时注册手动 OAuth 客户端
  gemini-github-mcp status                        查看本机部署配置与线上健康状态

从 GitHub 安装：
  npm install --global --allow-scripts=esbuild,fsevents,workerd https://github.com/hrygo/gemini-github-mcp-proxy/releases/latest/download/gemini-github-mcp-proxy.tgz

首次使用前：
  1. Node.js 22+
  2. Cloudflare 账号（运行 setup 时会自动打开浏览器登录）
  3. 准备 fine-grained GitHub PAT：https://github.com/settings/personal-access-tokens/new
`);
}

async function runBundledWrangler(wranglerArgs) {
  const require = createRequire(import.meta.url);
  const wranglerPackagePath = require.resolve("wrangler/package.json");
  const wranglerPackage = JSON.parse(await readFile(wranglerPackagePath, "utf8"));
  const wranglerBin = join(
    dirname(wranglerPackagePath),
    wranglerPackage.bin.wrangler,
  );
  const child = spawn(process.execPath, [wranglerBin, ...wranglerArgs], {
    cwd: root,
    stdio: "inherit",
  });
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("close", (code) => {
    process.exitCode = code ?? 1;
  });
}

async function showStatus() {
  const config = await readConfig();
  if (!config?.workerUrl) {
    console.log(`尚未找到本机部署配置（${configPath()}）。\n请先运行：gemini-github-mcp setup`);
    return;
  }

  console.log("\nGemini GitHub MCP Proxy 当前状态\n");
  console.log(`  Connector 名称：${CONNECTOR_NAME}`);
  console.log(`  MCP URL（默认）：${config.mcpUrl || `${config.workerUrl}/mcp`}`);
  console.log(`  MCP URL（全量）：${config.workerUrl}/mcp/all`);
  console.log(`  MCP URL（只读）：${config.workerUrl}/mcp/readonly`);
  console.log(
    `  Toolsets 范围：${config.upstreamToolsets || "未显式指定（上游 default）"}`,
  );
  console.log(
    `  单工具过滤：${config.upstreamTools === "all" || !config.upstreamTools ? "无（按 toolsets 透传）" : config.upstreamTools}`,
  );
  console.log(`  默认只读：${config.upstreamReadonly ? "是" : "否"}`);
  console.log(`  Insiders 模式：${config.upstreamInsiders ? "是" : "否"}`);
  if (config.configuredAt) {
    console.log(`  配置时间：${config.configuredAt}`);
  }
  console.log(`  配置文件：${configPath()}`);

  try {
    const response = await fetch(`${config.workerUrl}/health`, {
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok && body.status === "ok") {
      console.log("  线上状态：✓ 正常（/health → ok）\n");
    } else {
      console.log(`  线上状态：✗ 异常（HTTP ${response.status}）\n`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.log(
      `  线上状态：✗ 无法连接（${error instanceof Error ? error.message : error}）\n`,
    );
    process.exitCode = 1;
  }
}

const args = process.argv.slice(2);
const command = args.shift() || "setup";

if (command === "--help" || command === "-h" || command === "help") {
  help();
  process.exit(0);
}
if (command === "--version" || command === "-v" || command === "version") {
  const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  console.log(packageJson.version);
  process.exit(0);
}
if (command === "login") {
  await runBundledWrangler(["login", ...args]);
} else if (command === "status") {
  await showStatus();
} else {
  const script = scripts[command];
  if (!script) {
    console.error(`未知命令：${command}\n`);
    help();
    process.exit(1);
  }

  const scriptPath = fileURLToPath(new URL(script, import.meta.url));
  const child = spawn(process.execPath, [scriptPath, ...args], {
    stdio: "inherit",
  });
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("close", (code) => {
    process.exitCode = code ?? 1;
  });
}
