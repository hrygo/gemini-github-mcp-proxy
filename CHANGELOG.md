# Changelog

本文件记录项目的版本变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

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
