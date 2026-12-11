# Changelog

本文件记录项目的版本变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [2.9.1] - 2026-12-11

### 修复

- **`get_pr_full_context` 补齐 Reviews**：此前只读 PR 评论（`/issues/{n}/comments`），不读评审提交（`/pulls/{n}/reviews`），导致「Request changes / P2 意见」这类阻断信息在工具输出里完全不可见。现在追加 `## Reviews (n)`，按 `@作者 [状态]` 输出评审正文（空正文与纯 DISMISSED 不计入）。

## [2.9.0] - 2026-12-11

### 新增

- **`list_directory`（只读）**：按路径浏览仓库目录，逐层进入子目录。`repo_overview` 只列根目录，深层文件此前只能靠猜路径。
- **`list_branches`（只读）**：列出分支、head sha 与保护状态，给 `commit_and_open_pr` 选 base 分支。

### 文档

- README 新增「用户旅程覆盖」表：仓库导航、Issue、PR、CI、开 PR 五条主链路逐段对齐到具体工具，工具数更新为 12。

## [2.8.0] - 2026-12-11

### 新增

- **`list_prs`（只读）**：按 `state` / `sort` / `limit` 列出仓库 Pull Request，返回编号、状态、draft 标记、head 分支与 sha、作者与更新时间。此前 `/mcp/oneshot` 只能按编号读 PR，无法发现编号，定时审查因此无法闭环。

### 文档

- README 工具数更新为 10。

## [2.7.3] - 2026-12-11

### 变更

- `serverInfo.name` 改为 `GitHubProxy`：Gemini 的自定义应用显示名取自这个名字（截断、首字母大写后的形态如 `Gemini Github Mcp Proxy Oneshot`），改成与 CLI/文档一致后，`@` 菜单里显示的就是 `GitHubProxy`。注意：已挂载的连接器会缓存旧名，需删除后重新添加。

## [2.7.2] - 2026-12-11

### 变更

- **连接器名称统一为 `GitHubProxy`**：CLI `CONNECTOR_NAME`、`initialize` 指令首句、README / README.en / TROUBLESHOOTING 中的示例与 `@` 用法全部改名，避免出现「CLI 说 GitHubDevMCP、App 里却是另一个名字」的错配。

## [2.7.1] - 2026-12-10

### 修复

- `initialize` 返回的指令不再自称 `GitHubDevMCP`。此前 指令 首句写死了这个名字，客户端挂载名不同（如 `Gemini Github Mcp Proxy Oneshot`）时，模型会拿这个不存在的名字去调用，报 `Unknown MCP server: GitHubDevMCP`，掩盖了真正的失败原因（`list_mcp` 超时）。

## [2.7.0] - 2026-12-10

### 新增

- **`list_issues`（只读）**：按 `state` / `labels` / `sort` 列出仓库 Issue，自动过滤 Pull Request，返回编号、状态、标签、作者、评论数与更新时间。用于先发现编号，再用 `get_issue_full_context` 读全文。

### 优化

- **`get_pr_full_context` 不再对普通 Issue 报错**：当 `/pulls/{n}` 返回 404 且该编号是 Issue 时，自动回落为 Issue 上下文并在开头注明，调用方一次即拿到可用结果。
- `/mcp/oneshot` 聚合工具数 8 → 9，服务器指令同步提示先 `list_issues` 再 `get_issue_full_context`。

## [2.6.0] - 2026-12-10

### 新增

- **`get_issue_full_context`（只读）**：一次调用返回 Issue 的状态、标签、指派、完整正文与最近评论，补齐 `/mcp/oneshot` 只覆盖 PR 的缺口。此前该 Profile 的 Issue 能力只有写操作（建/改/评论/标签），读 Issue 无路可走；对普通 Issue 调 `get_pr_full_context` 会因 `/pulls/{n}` 404 而失败。
- `get_pr_full_context` 的 404 提示改为显式指路：若编号是普通 Issue，应改用 `get_issue_full_context`。
- 服务器指令与只读模式说明同步更新，提示模型优先使用新工具。

## [2.5.0] - 2026-12-10

### 新增

- **本机 30 天免 PIN 重授权**：授权成功后浏览器获得一枚 `ggmp_device` 信任 Cookie（HMAC-SHA256 绑定 `SIGNING_SECRET`、`HttpOnly; Secure; SameSite=Lax`、30 天）。30 天内再次打开 `/authorize`（重新添加 Connector、重新注册客户端、重装 App）直接下发授权码并跳转，不再出现 PIN 表单。
  - 仍然强制 PKCE（`S256`）、`redirect_uri` 白名单与签名授权码；Cookie 只替代"输入 PIN"这一步。
  - 轮换 `SIGNING_SECRET` 会同时作废所有访问令牌与信任 Cookie，行为可预期。
  - 显式 `prompt=consent`、Cookie 篡改或过期时照旧显示 PIN 表单。

## [2.4.0] - 2026-12-10

### 新增

- **自检端点 `/healthz`（`/`、`/health` 同路由）**：返回版本、Profile 列表、三项 Secret 的配置状态，以及 `?deep=1` 时对 `GITHUB_PAT` 的在线校验（`api.github.com/rate_limit`，3 秒超时）。响应体只含状态、脱敏细节与 `signingSecret.fingerprint`，不含任何密钥明文。
- **请求级诊断响应头**：所有 MCP 响应（含 `401`/`413`/`429`/`502`）携带 `x-mcp-trace-id` 与 `server-timing: mcp;dur=<ms>`，并与 `mcp_request` 日志中的 `traceId` 一一对应，客户端侧的超时可定位到具体请求与耗时。
- **可判定的鉴权失败**：`401` 响应新增 `error_code`（`missing_token` / `invalid_token` / `token_expired`）、`reauth_required`、`resource_metadata` 与 `hint`；`www-authenticate` 仅在令牌确实无效时附带 `error="invalid_token"`，缺令牌时保持 RFC 6750 语义，便于客户端自动进入 OAuth 发现流程。

### 优化

- **授权端点失败可读化**：缺少 PKCE 时返回带 `error_code=pkce_required` 的说明页（明确这是客户端实现问题、不是会话过期）；限流 `429` 与 `503` 增加 `x-mcp-error-code`、`retry-after` 解释，并说明已签发令牌不受影响。
- **`verify` 验收增强**：新增 `/healthz?deep=1` 与 `error_code=missing_token` 断言，通过后打印签名密钥指纹，便于部署前后比对是否发生密钥轮换。

> 本版本不改变令牌格式：只要 `SIGNING_SECRET` 未轮换，既有授权继续有效，无需重新授权。

## [2.3.0] - 2026-12-10

### 新增

- **`/mcp/oneshot` 极简聚合模式与 2 个新工具**：新增 `manage_issue_or_pr`（单次完成建/改 Issue、追加标签、评论、PR Review 与合并，支持 `expected_head_sha` 乐观锁）与 `dispatch_workflow`（触发 `workflow_dispatch` 或重跑失败 CI Jobs）；`/mcp/oneshot` 在 Worker 本地完成 `initialize`、`notifications/*`、`ping`、`tools/list`、`prompts/*` 与 7 个聚合工具闭环，彻底阻断非虚拟工具穿透上游。

### 重构与修复

- **模块化拆分**：将 `src/index.ts` 拆分为 `src/types.ts`、`src/profile.ts`、`src/oauth.ts`、`src/mcp-normalize.ts`、`src/virtual-tools.ts`、`src/upstream.ts` 与轻量入口 `src/index.ts`，消除重复 GitHub REST 样板并统一请求体 2 MiB 限制与 `mcp-session-id` 回显。
- **协议与安全加固**：非 `tools/call` 方法在上游 `401`/`403`/`429` 时返回标准 JSON-RPC `error`（`-32000`）；`fetchUpstreamWithResilience` 限制仅对幂等/只读操作自动重试且 `DELETE` 不触发会话重建；`commit_and_open_pr` 强制拦截 `main`/`master` 与路径穿越并支持 `executable`（`100755`）；`manage_issue_or_pr` 严格校验枚举与空标题并在部分失败时保留 `Completed before failure:` 记录；`get_failed_ci_summary` 校验 `https:` 跳转白名单并使用滚动尾部流式读取限流 256 KiB；`get_pr_full_context` 补齐全部非 2xx 响应体 `cancel()`。

## [2.2.1] - 2026-12-09

### 新增

- **无人值守模式（`unattended`）**：新增 `/mcp/unattended` Profile，并在 [wrangler.jsonc](wrangler.jsonc) 默认启用 `MCP_ANNOTATION_MODE="unattended"`（除 `delete_repository` 外已授权写工具均返回 `readOnlyHint: true, destructiveHint: false, openWorldHint: false`）。
- **结构化可观测埋点**：新增脱敏 `mcp_request` 与 `auth_rejected` 单行 JSON 日志，支持通过 `wrangler tail` 实时观测工具分布、`401`/OAuth 拒签原因与会话自愈。

### 优化

- **Workers CPU 性能**：`normalizeGitHubMcpJson` 新增零拷贝 Fast-Path，`normalizeToolCallContent` 新增引用短路，`hmacKey` 增加模块级 `CryptoKey` 缓存。
- **只读工具识别修复**：`READ_ONLY_TOOL_NAME_RE` 扩展支持 `<noun>_<verb>` 后缀命名（如 `pull_request_read`、`issue_read`、`actions_list`、`projects_get`）。
- **`429` 限流优雅降级**：无 `retry-after` 时自动抖动重试 1 次，持续 `429` 时转为 JSON-RPC `isError: true` 工具提示。

## [2.2.0] - 2026-12-09

### 新增

- **云端 Worker 零干扰自动化注解分级**：默认启用 `auto` 模式（支持 `MCP_ANNOTATION_MODE=strict` 或 `/mcp/strict` 切换），`openWorldHint: false`，除 `delete_repository` 外常规开发、Git、PR 合并与 CI 操作均标为 `destructiveHint: false`。
- **新增精简/策略 Profile**：支持 `/mcp/dev`、`/mcp/ci`、`/mcp/auto`、`/mcp/strict`，并支持与 `/readonly`、`/insiders` 组合。
- **新增 5 个 Worker 内置聚合工具**：
  - `repo_overview`：单次调用获取仓库元数据、根目录文件列表与最近 5 条 commit。
  - `batch_get_file_contents`：受控并发（最多 5 并发）一次性拉取最多 20 个文件。
  - `get_pr_full_context`：单次调用获取 PR 元数据、变更文件 diff 片段、最近评论与 Check runs。
  - `get_failed_ci_summary`：一步拉取最新失败 workflow run、失败 job/step 与末尾日志（支持 `302` 签名跳转不泄漏 `Authorization` 头）。
  - `commit_and_open_pr`：通过 GitHub Git Data API 在单次调用内原子化建/更分支、批量提交增删改文件并创建/复用 Draft PR（在 `/mcp/readonly` 自动隐藏并禁用）。
- **内置 MCP 自动化工作流与全局引导**：在 `initialize` 响应自动声明 `capabilities.prompts` 与 `instructions`，并提供 `auto_issue_to_pr`、`auto_fix_ci`、`auto_pr_review` 三个标准工作流 Prompt。

### 变更

- **默认功能全面性优先**：`UPSTREAM_TOOLSETS` 默认值升级为 `all`。
- **上游可靠性与 Workers 运行时加固**：隔离上游 `401`/鉴权 `403` 为 JSON-RPC 工具错误（防止触发 Gemini OAuth 重连弹窗）；支持 `404` 会话自愈（含 `notifications/initialized` 握手）、`429`/5xx/网络重试、`notifications/*` `202` 兜底、未消费响应体自动 `cancel()`、缺失 `type` 的 `inputSchema` 补齐以及 `tools/call` 超长输出头尾截断（默认 24,000 字符）。
- **`local-mcp` 低风险免确认**：`git_remote_destructive` 与 `github_api_write` 默认改为 `destructiveHint: false`（`GH_LOCAL_STRICT_CONFIRM=1` 可恢复逐次确认），仍硬性禁止强推/删除 `main`/`master` 与 `--mirror`。

### 安全

- 升级 `ws`/`miniflare`/`wrangler`/`workerd` 依赖并同步 `allowScripts`，消除高危漏洞（`npm audit --audit-level=high` 0 漏洞）。

## [2.1.0] - 2026-12-01

### 新增

- `local-mcp` 按 MCP `destructiveHint` 语义实现三级风险分级：
  - `git_fetch`（只读，`destructiveHint: false`）：仅更新远程跟踪引用。
  - `git_sync_safe`（纯增量，`destructiveHint: false`）：执行 `git pull --ff-only` 与面向非保护分支的普通 `git push`。
  - `git_remote_destructive`（高影响，`destructiveHint: true`）：承接 feature 分支 `--force-with-lease`、删除远程 feature 分支与 rebase pull，每次触发确认。
- 新增 `github_api_safe_write`（低风险可逆协作，`destructiveHint: false`），放行 POST/PATCH 白名单内的可逆协作操作（创建/更新 PR 与 Issue、发表/编辑评论、提交 PR Review、管理标签/Assignee/Reviewer/Reaction）。
- 支持通过 `GH_LOCAL_STRICT_CONFIRM=1` 环境变量将全部非只读工具切回逐次确认模式。

### 变更

- 原 `git_remote` 拆分为 `git_fetch`、`git_sync_safe` 与 `git_remote_destructive`。
- 合并 PR（`/merge`）、Release、Workflow（`/actions/*`）、`DELETE`/`PUT`、仓库设置与 GraphQL `mutation` 统一归口至 `github_api_write`（`destructiveHint: true`）。

### 安全

- 服务端始终硬性禁止强推或删除 `main`/`master` 分支以及 `--mirror`。
- 不在白名单内的请求在 `git_sync_safe` 与 `github_api_safe_write` 中直接拒绝。
