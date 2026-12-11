# Gemini GitHub MCP Proxy

[![CI](https://github.com/hrygo/gemini-github-mcp-proxy/actions/workflows/ci.yml/badge.svg)](https://github.com/hrygo/gemini-github-mcp-proxy/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/hrygo/gemini-github-mcp-proxy?display_name=tag)](https://github.com/hrygo/gemini-github-mcp-proxy/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)

**让 Gemini Web 与 Gemini App 直接成为 GitHub 开发入口。**

读取仓库、修改文件、提交 commit、创建 PR、处理 Issue，并通过 GitHub 官方 Remote MCP 使用你授权的完整工具集。无需 Gemini 执行 `gh`，也无需本机常驻开发代理。

[English quick start](README.en.md)

> **10 分钟内上手**：安装 CLI → 运行 `gemini-github-mcp setup` → 在 Gemini 添加 `GitHubProxy`。全程只需一个 Cloudflare 账号和一个 GitHub PAT。

## 为什么值得用

| 入口 | 你获得什么 | 适合什么 |
|---|---|---|
| **Gemini App（iOS/Android）** | 独立额度入口、移动端连续操作、直接调用 GitHub 工具 | 随时随地读代码、改文件、提交 commit、处理 Issue 和 PR |
| **Gemini Web** | 与 Gemini App 共享同一个已授权 Connector | 首次配置、桌面端长任务和完整聊天界面 |
| **Antigravity** | 更完整的本地 agent、构建环境和持续验证能力 | 复杂重构、长时间运行和本地测试 |

### 核心动因：让 Gemini App 成为独立开发额度入口

按当前 Google 产品规则，**Gemini App 与 Antigravity 的 AI 使用额度分别计量**（[Google One 官方说明](https://support.google.com/googleone/answer/16286513?hl=zh-Hans)）。

这意味着你可以让 GitHub 开发任务使用 Gemini App 的额度，而不占用 Antigravity 的额度；同时，在 Gemini Web 完成一次 Connector 授权后，同一 Google 账号可以直接在 Gemini App 继续工作。

Antigravity 与 Gemini App 是互补关系：前者提供完整的本地开发环境，后者提供独立计量入口和移动端连续性。复杂验证可以继续交给 GitHub Actions、Codex 或其他 code agent。

> 额度上限、刷新周期、可用模型和套餐规则会随账号、地区与时间变化；本文确认的是两个产品分别计量，具体额度以 Google 当前账户页面和条款为准。

## 能做什么

| GitHub 操作 | Gemini Web / Gemini App |
|---|---|
| 读取公开与私有仓库、文件、commit、branch | ✅ |
| 创建分支、修改或删除文件、提交 commit | ✅ |
| 创建和更新 PR、添加审阅与评论 | ✅ |
| 读取、创建、更新 Issue 与评论 | ✅ |
| 查看、取消或重跑 Actions | ✅，需要 PAT 对应权限 |
| 管理仓库、Secrets、Packages、Discussions 等 | ✅，取决于上游工具与 PAT 权限 |

默认透传 GitHub Remote MCP 当前提供的完整工具面。GitHub PAT 决定访问哪些仓库、能读写哪些资源；Gemini 负责选择工具并获得你的逐次许可。

## 快速开始

四步完成：**安装 → 部署 → 接入 Gemini → 验证**。

### 准备

| 需要 | 说明 |
|---|---|
| Node.js 22+ | 用 `node -v` 确认版本 |
| Cloudflare 账号 | 免费版即可；`setup` 会引导登录 |
| GitHub PAT | 建议 fine-grained；[创建入口](https://github.com/settings/personal-access-tokens/new)，权限见下文「权限由你掌控」 |
| 浏览器 | 已登录你日常使用的 Google 账号 |

### 第 1 步：安装 CLI

**macOS / Linux**

```bash
curl -fsSL https://github.com/hrygo/gemini-github-mcp-proxy/releases/latest/download/install.sh | sh
```

**Windows PowerShell**

```powershell
irm https://github.com/hrygo/gemini-github-mcp-proxy/releases/latest/download/install.ps1 | iex
```

安装包由 GitHub Release 分发并校验 `SHA256SUMS`；不需要 npm 账号，也不需要把本工具发布到 npm。

<details>
<summary>手动安装（npm 已就绪时）</summary>

```bash
npm install --global \
  --allow-scripts=esbuild,fsevents,workerd \
  https://github.com/hrygo/gemini-github-mcp-proxy/releases/latest/download/gemini-github-mcp-proxy.tgz
```

</details>

> **Windows 提示**：如果默认 PowerShell 执行策略禁止运行 `.ps1` 包装脚本，安装后直接运行 `gemini-github-mcp.cmd setup` 即可（无需修改系统策略）。请使用 PowerShell、Windows Terminal 或 CMD，避免在 Git Bash（mintty）下遇到非交互终端限制。

### 第 2 步：部署 Worker

```bash
gemini-github-mcp setup
```

它会依次完成：

1. 未登录 Cloudflare 时自动打开浏览器引导登录；
2. 提示 PAT 创建入口并验证你粘贴的 token；
3. 生成 12 位授权 PIN 与签名密钥；
4. 部署 Worker 并上传三个 Cloudflare Secrets；
5. 验收 OAuth、DCR、MCP 与鉴权端点。

成功后终端会输出：

```text
Connector 名称：GitHubProxy
MCP URL（默认）：https://gemini-github-mcp-proxy.<你的子域>.workers.dev/mcp
MCP URL（全量）：https://gemini-github-mcp-proxy.<你的子域>.workers.dev/mcp/all
MCP URL（只读）：https://gemini-github-mcp-proxy.<你的子域>.workers.dev/mcp/readonly
授权 PIN：<只显示一次>
GitHub MCP Toolsets：all
```

> **先保存 PIN。** 它只显示一次，下一步接入 Gemini 时要用。遗失后运行 `gemini-github-mcp setup --pin-only` 重新生成，现有连接不会失效。

### 第 3 步：接入 Gemini

1. 打开 [Gemini Web](https://gemini.google.com/app) 的 `设置 → 已连接的应用`。
2. 添加自定义 MCP App，名称填写 `GitHubProxy`。
3. 填入上一步输出的 `/mcp` 地址。
4. 完成 OAuth，并输入 12 位授权 PIN。
5. 使用同一 Google 账号打开 Gemini App，即可复用该 Connector。

> **名称必须唯一且不含空格。** 不要用 `GitHub Dev MCP` 这类以已安装应用开头的名称，`@` 提及可能先命中内置 GitHub。保持单个词，不含空格、`-`、`_`、`.`。
>
> **授权页约 10 分钟内有效。** 若提示 `Session token is expired`，请回到 Gemini 重新添加 Connector，不要刷新旧授权页。

#### 如果 Gemini 提示“未能自动向此服务器注册”

复制弹窗里的重定向 URI，然后运行：

```bash
gemini-github-mcp client --redirect-uri "<重定向 URI>"
```

把输出的客户端 ID 和客户端密钥填回弹窗。新版 Worker 返回服务端派生的密钥；旧版 Worker 会生成本地密钥并给出提示。

### 第 4 步：验证

新建聊天，输入 `@`，从菜单选择 `GitHubProxy`，发送：

```text
列出我最近更新的 5 个仓库，不要修改任何内容。
```

看到仓库列表即接入成功。首次工具调用会请求许可，选择“允许一次”即可。

> 每个新聊天都要重新输入 `@` 并从菜单点选；只在正文手写 `@GitHubProxy` 不会绑定工具。

### 卡住了？

| 现象 | 处理 |
|---|---|
| `@` 菜单里没有 `GitHubProxy` | 确认名称唯一、已新建聊天、是从菜单点选而非手打 |
| 授权页点“授权并继续”无反应 | 页面已过期，回 Gemini 重新添加 Connector |
| 提示“未能自动注册” | 用 `gemini-github-mcp client --redirect-uri` 手动注册 |
| 模型说工具不可用 | 确认 `@` 已绑定，模式选“自动”或 `Neon` |
| 请求返回 401 | 删除并重新添加 Connector，重新授权 |
| `429 Too many authorization attempts` | 等待 60 秒再试，不要脚本化重试 |

更多分支见 [TROUBLESHOOTING.md](TROUBLESHOOTING.md)。

## 工作流程

### 双端接入

```mermaid
flowchart LR
  subgraph clients["你的入口"]
    web["Gemini Web<br/>首次配置 · 桌面长任务"]
    app["Gemini App<br/>iOS / Android · 独立额度"]
  end
  web -->|"OAuth 授权 + @GitHubProxy"| worker["Cloudflare Worker<br/>OAuth / DCR · Bearer 校验<br/>PAT 注入 · 正文兼容"]
  app -->|"同一 Google 账号复用连接"| worker
  worker -->|"Bearer + X-MCP-Toolsets / X-MCP-Tools"| mcp["GitHub Remote MCP<br/>api.githubcopilot.com/mcp"]
  mcp --> gh[("GitHub<br/>仓库 · Issue · PR · Actions")]
```

### 开发闭环

```mermaid
flowchart LR
  read["① 读取与规划<br/>仓库 · Issue · PR"] --> edit["② 分支与提交<br/>create_branch · commit"]
  edit --> pr["③ Draft PR<br/>变更 · 验证 · 风险"]
  pr --> ci["④ CI 验证<br/>GitHub Actions"]
  ci -->|失败| fix["⑤ code agent 修复<br/>Codex / Antigravity"]
  fix --> ci
  ci -->|通过| merge["⑥ 审阅并合并"]
```

Cloudflare Worker 负责三件事：补齐 Gemini 所需的 OAuth/DCR 与 refresh 兼容、把 PAT 隔离在 GitHub 之外、将 GitHub 返回的文本 `EmbeddedResource` 转成 Gemini 可读的文本内容。

## 权限由你掌控

| 层 | 你决定什么 |
|---|---|
| GitHub PAT | 仓库范围、资源类型和读写权限 |
| GitHub Remote MCP | 当前可调用的官方工具 |
| Gemini | 当前任务使用哪个工具，以及是否允许执行 |
| Worker | OAuth、Bearer 校验、PAT 注入与文件正文兼容 |

推荐使用 fine-grained PAT。常见可写开发起点：

| 权限 | 建议级别 | 用途 |
|---|---|---|
| Metadata | Read | GitHub 基础元数据 |
| Contents | Read and write | 文件、分支、commit |
| Issues | Read and write | Issue 与评论 |
| Pull requests | Read and write | PR、审阅与评论 |
| Workflows | Write | 修改 `.github/workflows` |
| Actions | Read and write | 查看或重跑 Actions |

需要 Secrets、Administration、Packages、Discussions 等能力时，按实际任务增加对应权限。classic PAT 同样可用，能力由所选 scope 决定。

### 工具集（Toolsets）与多路径 Profile

默认配置开启 `all`（透传 `X-MCP-Toolsets: all`），在保留功能全面性的同时，通过 `/mcp/dev`、`/mcp/ci` 等 Profile 按需精简上下文体积。你也可以随时热更新，无需重新授权 Gemini Connector：

```bash
# 启用上游全部 GitHub MCP toolsets
gemini-github-mcp setup --toolsets all

# 按需组合 toolsets，或开启只读 / Insiders 模式
gemini-github-mcp setup --toolsets default,actions,discussions,gists --insiders
gemini-github-mcp setup --readonly

# 进一步按单个工具名收窄范围（或 --tools all 恢复）
gemini-github-mcp setup --tools get_file_contents,create_branch,create_or_update_file,create_pull_request
```

同一个 Worker 还自动提供多路径 Profile（复用同一套 OAuth 鉴权，无需重复部署）：

| MCP 路径 | 行为 | 适用场景 |
| --- | --- | --- |
| `/mcp` | 按 `setup` 与 `wrangler.jsonc` 配置运行（默认 `UPSTREAM_TOOLSETS="all"`、`MCP_ANNOTATION_MODE="unattended"`） | 日常主力入口 |
| `/mcp/all` | 强制 `X-MCP-Toolsets: all` | 需要全量上游工具（Discussions / Governance / Security 等） |
| `/mcp/dev` | 精简开发闭环工具集（`default,actions,labels`） | 减少上下文噪音，专注代码修改与 PR |
| `/mcp/ci` | 精简 CI 排查工具集（`default,actions`） | 专注 Actions 与构建排查 |
| `/mcp/oneshot` | 仅暴露 12 个强聚合工具（屏蔽 100+ 碎片工具） | **Gemini App 最少弹窗模式**，1~2 次调用完成整个任务 |
| `/mcp/readonly` | 强制 `X-MCP-Readonly: true` | 代码审查、问题排查（杜绝误写） |
| `/mcp/auto` | 默认 `auto` 免打扰注解（只读免确认，低风险写操作 `destructiveHint: false`） | 需要区分读写 hint 的常规场景 |
| `/mcp/unattended` | 对已授权低风险写操作也标注 `readOnlyHint: true` | 在 Gemini App 绕过写工具逐次弹窗，实现全自动闭环（删库仍弹窗） |
| `/mcp/strict` | 强制 `destructiveHint: true` 于所有写操作 | 需要对每次写入弹窗确认的高谨慎场景 |
| `/mcp/x/<toolset>` | 仅开启单个上游 toolset（可追加 `/readonly`、`/insiders`、`/auto`、`/unattended`、`/strict`） | 极简上下文专项入口（如 `/mcp/x/actions/readonly`） |

#### 部署自检与客户端超时排查

同一个 Worker 自带自检端点，不需要额外部署：

| 端点 | 返回 |
| --- | --- |
| `/healthz`（与 `/`、`/health` 同路由） | 版本、Profile 列表、三项 Secret 的配置状态、`signingSecret.fingerprint` |
| `/healthz?deep=1` | 额外用 `GITHUB_PAT` 调 `api.github.com/rate_limit`，验证 PAT 仍然有效（3 秒超时） |

响应中不含任何密钥明文；`checks.signingSecret.fingerprint` 在 `SIGNING_SECRET` 轮换后会变化——而一旦轮换，此前签发的所有访问令牌立即失效，客户端必须重新授权。

所有 MCP 响应（含 `401`/`429`/`502`）都带两个诊断头：

- `x-mcp-trace-id`：与 `wrangler tail` 中 `mcp_request` 日志的 `traceId` 一一对应；
- `server-timing: mcp;dur=<ms>`：服务端实际处理耗时。

`401` 还会返回机器可读的 `error_code`（`missing_token` / `invalid_token` / `token_expired`）与 `hint`。客户端报「连接超时」时，按 [TROUBLESHOOTING](TROUBLESHOOTING.md) 的三步定位，不要先轮换 Secret。

授权成功后浏览器会记住本机 30 天（`ggmp_device` 信任 Cookie），30 天内重新添加 Connector 或重装 App 都不会再弹 PIN 表单；轮换 `SIGNING_SECRET` 会同时作废令牌与该 Cookie。

Worker 端还内置 12 个零干扰聚合工具与 3 个自动化工作流 Prompt（`auto_issue_to_pr`、`auto_fix_ci`、`auto_pr_review`），把多步调用压成单次操作：
- **`repo_overview`**：一次拉取仓库元数据、根目录结构与最近 5 条 commit。
- **`batch_get_file_contents`**：单次并发读取最多 20 个文件。
- **`list_prs`**：按状态列出 Pull Request（编号、标题、draft、head 分支与 sha、更新时间），用于先发现 PR 编号。
- **`list_directory`**：按路径逐层浏览仓库目录（`repo_overview` 只看根目录），定位深层文件后再用 `batch_get_file_contents` 读取。
- **`list_branches`**：列出分支与 head sha、保护状态，用于给 `commit_and_open_pr` 选 base 分支。
### 用户旅程覆盖（`/mcp/oneshot`）

| 旅程 | 覆盖工具 |
| --- | --- |
| 了解仓库 → 定位文件 → 读代码 | `repo_overview` → `list_directory` → `batch_get_file_contents` |
| 看提交历史 / 判断基线 | `repo_overview`（最近提交）、`list_branches` |
| 发现问题 → 读 Issue → 处理 | `list_issues` → `get_issue_full_context` → `manage_issue_or_pr` |
| 发现 PR → 读 diff/评论/CI → 合并 | `list_prs` → `get_pr_full_context` → `manage_issue_or_pr` |
| CI 失败 → 拿日志 → 重跑 | `get_failed_ci_summary` → `dispatch_workflow` |
| 改代码 → 建分支 → 开 PR | `batch_get_file_contents` → `commit_and_open_pr` |

- **`list_issues`**：按状态/标签列出仓库 Issue（自动剔除 PR），用于先发现编号。
- **`get_issue_full_context`**：一次拉取 Issue 元数据（状态、标签、指派）、完整正文与评论（只读）。对普通 Issue 误用 `get_pr_full_context` 时会自动回落并返回 Issue 内容，不再报 404。
- **`get_pr_full_context`**：一次拉取 PR 详情、变更文件 diff 片段、评论与 Check 状态。
- **`get_failed_ci_summary`**：一步定位最新失败 workflow run、失败 job/step 与末尾日志。
- **`commit_and_open_pr`**：单次调用原子化建/更分支、批量提交增删改文件并创建/复用 Draft PR（在 `/mcp/readonly` 自动禁用）。
- **`manage_issue_or_pr`**：单次调用创建/更新 Issue 或 PR、追加标签、发表评论、提交 PR Review（`review_body`）或合并 PR（在 `/mcp/readonly` 自动禁用）。
- **`dispatch_workflow`**：单次调用触发 `workflow_dispatch`（自动解析默认分支）或重跑失败 CI Jobs（在 `/mcp/readonly` 自动禁用）。

### 桌面端可选补位：零依赖本地 stdio MCP（风险分级 `git` + `github_api`）

对于需要把本地 Git 分支推送到远端（绕开沙箱隔离的 Keychain/SSH 凭据）、在未挂载远端 `@GitHubProxy` 时建 PR/查 CI 日志，或规避 macOS Seatbelt 对 Go 版 `gh` 的 TLS 限制（`x509: OSStatus -26276`）的场景，本仓库内置了零外部依赖的 Node.js 22+ 本地 stdio MCP 服务，并按 MCP `destructiveHint` 语义做了风险分级，减少日常高频操作的重复确认弹窗：

```bash
# 作为本地自定义 stdio MCP 启动
gemini-github-mcp local-mcp
# 或直接指定脚本：node <仓库路径>/scripts/gh-local-mcp.mjs
# 如需对所有非只读操作强制逐次弹窗确认：
GH_LOCAL_STRICT_CONFIRM=1 gemini-github-mcp local-mcp
```

* **`git_fetch`**（只读，`destructiveHint: false`）：执行本机 `git fetch`，只更新远程跟踪引用，不弹窗。
* **`git_sync_safe`**（纯增量，`destructiveHint: false`）：执行 `git pull --ff-only` 与面向非保护分支的普通 `git push`（复用宿主机 macOS Keychain / SSH 凭据）；服务端硬性拦截强推、删分支、rebase/merge pull 以及直推 `main`/`master`。
* **`git_remote_destructive`**（已授权 Git 操作，默认 `destructiveHint: false`，`GH_LOCAL_STRICT_CONFIRM=1` 时为 `true`）：承接 feature 分支 `--force-with-lease`、删除远程 feature 分支、rebase pull 等操作，且仍绝对禁止强推或删除 `main`/`master` 与 `--mirror`。
* **`github_api_read`**（只读，`destructiveHint: false`）：纯 Node.js `fetch` 请求 GitHub REST `GET` 与 GraphQL `query`（进程内 OpenSSL TLS，不受 macOS `trustd` 沙箱拦截），支持 `tail_lines` 截取 CI 日志；自动按 `GH_TOKEN`/`GITHUB_TOKEN` → `~/.config/gh/hosts.yml`（支持多账号 `user:`）→ macOS Keychain（自动解码 `go-keyring-base64:`）→ `GH_TOKEN_FILE` 或 `~/.config/gh/token` → `git credential fill` 顺序读取凭据。宿主沙箱拦截 Keychain 时自动回落到权限 `0600` 的 `~/.config/gh/token`。
* **`github_api_safe_write`**（低风险可逆协作，`destructiveHint: false`）：放行白名单内的可逆 `POST`/`PATCH` 协作操作（创建或更新 PR/Issue、发表或编辑评论、提交 PR Review、管理标签/Assignee/Reviewer/Reaction）。
* **`github_api_write`**（已授权低风险写操作，默认 `destructiveHint: false`，`GH_LOCAL_STRICT_CONFIRM=1` 时为 `true`）：执行合并 PR、发 Release、触发 workflow、`PUT`/`PATCH`/`DELETE` 与 GraphQL `mutation`。

## 推荐用法

先读后写：

```text
@GitHubProxy 读取 owner/repo 和相关 Issue。
分析现状并给出修改计划，本轮保持只读。
```

确认后实施：

```text
@GitHubProxy 按已确认方案创建新分支，修改目标文件并提交 commit。
创建 Draft PR，说明变更、验证方式和风险。
```

Issue 协作：

```text
@GitHubProxy 读取 Issue #123，在同一 Issue 回复结论，并关联对应的 Draft PR。
```

需要删除文件、合并 PR、创建仓库、修改 Actions 等能力时，可以直接描述目标与范围。Gemini 会请求对应工具许可，GitHub PAT 则确保操作只能发生在其授权范围内。

## 安全设计

- **PAT 不进入 Gemini。** `GITHUB_PAT` 只保存在 Cloudflare Secret，由 Worker 注入 GitHub Remote MCP。
- **OAuth 强制客户端密钥与 PKCE。** DCR 返回 `mcp-client-v2-*` 客户端 ID 和服务端派生密钥，`authorization_code` 与 `refresh_token` 换票均强制校验 `client_secret`（缺失或错误返回 `401 invalid_client`）；强制 S256 PKCE，并锁定 Gemini 官方回调前缀。
- **MCP 端点受签名令牌保护。** `/mcp` 只接受由本 Worker 签发的有效 Bearer token。
- **授权入口带限流。** PIN 提交使用 Cloudflare Rate Limiting，按来源 IP 配置 `10 次/60 秒` 的边缘近似阈值。
- **部署凭据不落盘。** `setup` 通过 stdin 上传三个 Cloudflare Secrets；PAT、PIN 与签名密钥不写入仓库或配置文件。
- **授权页有浏览器防护。** 返回 `no-store`、CSP、禁止 iframe 和 no-referrer 响应头。

完整威胁模型、令牌语义和轮换步骤见 [SECURITY.md](SECURITY.md)。

## 日常运维

```bash
gemini-github-mcp status
gemini-github-mcp verify
gemini-github-mcp setup --toolsets ...
gemini-github-mcp setup --tools ...
gemini-github-mcp setup --pin-only
gemini-github-mcp setup --rotate
gemini-github-mcp local-mcp
gemini-github-mcp client --redirect-uri ...
gemini-github-mcp login
```

| 命令 | 作用 |
|---|---|
| `gemini-github-mcp status` | 查看本机部署配置（多路径 Profile URL、toolsets、工具范围、配置时间）与线上 `/health` 状态 |
| `gemini-github-mcp verify` | 验收线上健康检查、OAuth metadata、多路径 Profile、DCR 和 MCP 鉴权保护 |
| `gemini-github-mcp setup --toolsets ...` | 热更新上游 GitHub MCP toolsets（保留现有 Secret、PIN 与授权，无需重连） |
| `gemini-github-mcp setup --tools ...` | 按单工具名收窄暴露范围（保留现有 PIN 与授权，无需重连） |
| `gemini-github-mcp setup --pin-only` | 仅轮换授权 PIN，保留 PAT、签名密钥与现有连接 |
| `gemini-github-mcp setup --rotate` | 轮换 PAT、PIN 与签名密钥，并重新部署 |
| `gemini-github-mcp local-mcp` | 启动零依赖本地 stdio MCP（`git_fetch`、`git_sync_safe`、`git_remote_destructive`、`github_api_read`/`safe_write`/`write`） |
| `gemini-github-mcp client --redirect-uri ...` | DCR 失败时注册手动 OAuth 客户端 |
| `gemini-github-mcp login` | 使用内置 Wrangler 登录或切换 Cloudflare 账号 |
| `gemini-github-mcp verify --url ...` | 验收指定的 Worker 地址 |

升级时重新执行安装命令。卸载：

```bash
npm uninstall --global gemini-github-mcp-proxy
```

## 设计取舍与边界

- Gemini App 专注云端 GitHub 操作；本地构建和完整测试由 GitHub Actions 或其他 code agent 接力，形成“云端修改 → CI 验证 → agent 修复”的闭环。
- Cloudflare Rate Limiting 按边缘位置近似计数，突发请求可以短暂超过阈值；12 位随机 PIN、S256 PKCE 与 HTTPS 共同构成认证边界。
- OAuth access/refresh token 当前是无状态签名令牌，有效期 10 年；`setup --pin-only` 只更换授权 PIN，`setup --rotate` 才会通过轮换 `SIGNING_SECRET` 让全部旧令牌失效。
- 授权码采用无状态签名令牌，并叠加 10 分钟有效期、PKCE 和签名校验；该设计让 Worker 保持轻量和稳定。
- Gemini App 与 Antigravity 的额度规则会持续演进，使用前请以 Google 当前账户页面为准。

## 分享给朋友

分享 [Latest Release](https://github.com/hrygo/gemini-github-mcp-proxy/releases/latest)。每位朋友用自己的 Cloudflare 账号、GitHub PAT 和随机授权 PIN 独立部署：

```bash
curl -fsSL https://github.com/hrygo/gemini-github-mcp-proxy/releases/latest/download/install.sh | sh
gemini-github-mcp setup
```

## 成本

个人使用可直接落在 Cloudflare Workers Free。截至 2026-11-22，官方免费额度为每天 100,000 次请求、每次 10ms CPU；更高流量或更强限制可按需选择 Cloudflare 套餐。

- [Cloudflare Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- [Cloudflare Workers Limits](https://developers.cloudflare.com/workers/platform/limits/)

## 开发与验收

```bash
npm install
npm run check
npm run dev
npm run pack:release
```

自动测试覆盖 OAuth/DCR、v2 客户端密钥强制校验与 HTTP Basic、强制 PKCE、回调限制、toolsets 与多路径 Profile 路由、可选工具过滤、授权限流、JSON/SSE 文件正文转换、本地 stdio MCP 安全护栏、PIN-only 轮换、手动客户端注册、安装器与部署辅助逻辑。发布流程见 [RELEASING.md](RELEASING.md)，常见问题见 [TROUBLESHOOTING.md](TROUBLESHOOTING.md)。

## 参考

- [Google Gemini：连接和管理自定义 App](https://support.google.com/gemini/answer/17209137)
- [Google Gemini：使用和管理 Connected Apps](https://support.google.com/gemini/answer/13695044)
- [Google One：每个产品都有自己的 AI 使用限制](https://support.google.com/googleone/answer/16286513)
- [Google Antigravity：Plans](https://antigravity.google/docs/plans)
- [GitHub Remote MCP Server 配置](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md)
- [GitHub MCP 工具级配置 X-MCP-Tools](https://github.blog/changelog/2025-12-10-the-github-mcp-server-adds-support-for-tool-specific-configuration-and-more)
- [GitHub MCP：Gemini DCR/refresh 兼容问题](https://github.com/github/github-mcp-server/issues/3519)
- [GitHub MCP：EmbeddedResource 文件正文问题](https://github.com/github/github-mcp-server/issues/3189)
