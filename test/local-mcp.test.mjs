import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTools,
  decodeGhKeychainValue,
  formatOutput,
  handleRpcMessage,
  isStrictConfirm,
  readConfiguredTokenFile,
  resolveGitHubToken,
  resolveTimeoutMs,
  runBinary,
  SERVER_INFO,
  stripAnsi,
  validateGitFetchArgs,
  validateGitHubApiArgs,
  validateGitRemoteArgs,
  validateGitSyncSafeArgs,
} from "../scripts/gh-local-mcp.mjs";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

describe("gh-local-mcp", () => {
  it("loads server version dynamically from package.json", () => {
    expect(SERVER_INFO.name).toBe("gemini-github-local-mcp");
    expect(SERVER_INFO.version).toBe(pkg.version);
  });

  it("parses GH_LOCAL_STRICT_CONFIRM toggle", () => {
    expect(isStrictConfirm({})).toBe(false);
    expect(isStrictConfirm({ GH_LOCAL_STRICT_CONFIRM: "0" })).toBe(false);
    expect(isStrictConfirm({ GH_LOCAL_STRICT_CONFIRM: "1" })).toBe(true);
    expect(isStrictConfirm({ GH_LOCAL_STRICT_CONFIRM: "true" })).toBe(true);
    expect(isStrictConfirm({ GH_LOCAL_STRICT_CONFIRM: "YES" })).toBe(true);
  });

  it("validates github_api_read, github_api_safe_write, and github_api_write arguments", () => {
    const readRest = validateGitHubApiArgs(
      { path: "/repos/owner/repo/pulls", query: { state: "open" } },
      "read",
    );
    expect(readRest.ok).toBe(true);
    expect(readRest.method).toBe("GET");
    expect(readRest.url).toContain("/repos/owner/repo/pulls?state=open");

    expect(
      validateGitHubApiArgs(
        { protocol: "graphql", graphql_query: "query { viewer { login } }" },
        "read",
      ).ok,
    ).toBe(true);
    expect(
      validateGitHubApiArgs(
        {
          protocol: "graphql",
          graphql_query:
            'mutation { addStar(input:{starrableId:"1"}) { clientMutationId } }',
        },
        "read",
      ).ok,
    ).toBe(false);
    expect(
      validateGitHubApiArgs(
        { method: "POST", path: "/repos/owner/repo/pulls" },
        "read",
      ).ok,
    ).toBe(false);

    // github_api_safe_write: low-risk reversible POST/PATCH collaboration allowlist
    expect(
      validateGitHubApiArgs(
        { path: "/repos/owner/repo/pulls", body: { title: "Demo" } },
        "safe_write",
      ).ok,
    ).toBe(true);
    expect(
      validateGitHubApiArgs(
        { path: "/repos/owner/repo/issues", body: { title: "Bug" } },
        "safe_write",
      ).ok,
    ).toBe(true);
    expect(
      validateGitHubApiArgs(
        { path: "/repos/owner/repo/issues/42/comments", body: { body: "Hi" } },
        "safe_write",
      ).ok,
    ).toBe(true);
    expect(
      validateGitHubApiArgs(
        { path: "/repos/owner/repo/pulls/7/requested_reviewers", body: { reviewers: ["alice"] } },
        "safe_write",
      ).ok,
    ).toBe(true);
    expect(
      validateGitHubApiArgs(
        { method: "PATCH", path: "/repos/owner/repo/pulls/7", body: { title: "Updated PR" } },
        "safe_write",
      ).ok,
    ).toBe(true);
    expect(
      validateGitHubApiArgs(
        { method: "PATCH", path: "/repos/owner/repo/issues/42", body: { labels: ["bug"] } },
        "safe_write",
      ).ok,
    ).toBe(true);
    expect(
      validateGitHubApiArgs(
        { method: "PATCH", path: "/repos/owner/repo/issues/comments/99", body: { body: "Edited" } },
        "safe_write",
      ).ok,
    ).toBe(true);
    expect(
      validateGitHubApiArgs(
        { path: "/repos/owner/repo/pulls/7/merge" },
        "safe_write",
      ).ok,
    ).toBe(false);
    expect(
      validateGitHubApiArgs(
        { path: "/repos/owner/repo/releases", body: { tag_name: "v1.0.0" } },
        "safe_write",
      ).ok,
    ).toBe(false);
    expect(
      validateGitHubApiArgs(
        { method: "PATCH", path: "/repos/owner/repo" },
        "safe_write",
      ).ok,
    ).toBe(false);
    expect(
      validateGitHubApiArgs(
        { method: "DELETE", path: "/repos/owner/repo/pulls" },
        "safe_write",
      ).ok,
    ).toBe(false);
    expect(
      validateGitHubApiArgs(
        {
          protocol: "graphql",
          graphql_query:
            'mutation { addStar(input:{starrableId:"1"}) { clientMutationId } }',
        },
        "safe_write",
      ).ok,
    ).toBe(false);

    expect(
      validateGitHubApiArgs(
        { method: "POST", path: "/repos/owner/repo/pulls", body: { title: "Demo" } },
        "write",
      ).ok,
    ).toBe(true);
    expect(
      validateGitHubApiArgs(
        { method: "PUT", path: "/repos/owner/repo/pulls/7/merge" },
        "write",
      ).ok,
    ).toBe(true);
    expect(
      validateGitHubApiArgs(
        { method: "GET", path: "/repos/owner/repo/pulls" },
        "write",
      ).ok,
    ).toBe(false);
    expect(
      validateGitHubApiArgs({ path: "/repos/owner/repo with space" }, "read").ok,
    ).toBe(false);
  });

  it("validates git_fetch and git_sync_safe as additive-only", () => {
    expect(validateGitFetchArgs(["origin"])).toEqual({
      ok: true,
      gitArgs: ["fetch", "origin"],
    });
    expect(validateGitFetchArgs(["--upload-pack=bad", "origin"]).ok).toBe(false);
    expect(validateGitFetchArgs(["-c", "user.name=test"]).ok).toBe(false);

    expect(validateGitSyncSafeArgs("pull", ["origin", "main"])).toEqual({
      ok: true,
      gitArgs: ["pull", "--ff-only", "origin", "main"],
    });
    expect(validateGitSyncSafeArgs("pull", ["--rebase", "origin", "main"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("pull", ["--no-ff", "origin", "main"]).ok).toBe(false);

    expect(
      validateGitSyncSafeArgs("push", [
        "-u",
        "github",
        "docs/daily-report-template-and-wiring-design",
      ]),
    ).toEqual({
      ok: true,
      gitArgs: ["push", "-u", "github", "docs/daily-report-template-and-wiring-design"],
    });
    expect(
      validateGitSyncSafeArgs("push", ["-o", "ci.skip", "origin", "feat/demo"]),
    ).toEqual({
      ok: true,
      gitArgs: ["push", "-o", "ci.skip", "origin", "feat/demo"],
    });

    expect(validateGitSyncSafeArgs("fetch", ["origin"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", []).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["origin"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["origin", "main"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["origin", "master"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["origin", "HEAD:refs/heads/main"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["--force-with-lease", "origin", "feat/x"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["--force", "origin", "feat/x"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["origin", "+feat/x"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["--delete", "origin", "feat/x"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["origin", ":feat/x"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["--mirror", "origin"]).ok).toBe(false);
    expect(validateGitSyncSafeArgs("push", ["--all", "origin"]).ok).toBe(false);
  });

  it("validates git_remote actions and protects main/master from force push or deletion", () => {
    expect(validateGitRemoteArgs("fetch", ["origin"])).toEqual({
      ok: true,
      gitArgs: ["fetch", "origin"],
    });
    expect(validateGitRemoteArgs("pull", ["origin", "main"])).toEqual({
      ok: true,
      gitArgs: ["pull", "--ff-only", "origin", "main"],
    });
    expect(
      validateGitRemoteArgs("push", ["-u", "origin", "feat/compose-layout"]),
    ).toEqual({
      ok: true,
      gitArgs: ["push", "-u", "origin", "feat/compose-layout"],
    });
    expect(
      validateGitRemoteArgs("push", [
        "--force-with-lease",
        "origin",
        "feat/compose-layout",
      ]),
    ).toEqual({
      ok: true,
      gitArgs: ["push", "--force-with-lease", "origin", "feat/compose-layout"],
    });

    expect(validateGitRemoteArgs("push", ["--force", "origin", "main"]).ok).toBe(
      false,
    );
    expect(validateGitRemoteArgs("push", ["-f", "origin", "master"]).ok).toBe(
      false,
    );
    expect(
      validateGitRemoteArgs("push", ["origin", "+HEAD:refs/heads/main"]).ok,
    ).toBe(false);
    expect(validateGitRemoteArgs("push", ["--force", "origin"]).ok).toBe(false);
    expect(
      validateGitRemoteArgs("push", ["--delete", "origin", "main"]).ok,
    ).toBe(false);
    expect(validateGitRemoteArgs("push", ["origin", ":main"]).ok).toBe(false);
    expect(
      validateGitRemoteArgs("push", ["origin", ":refs/heads/main"]).ok,
    ).toBe(false);
    expect(validateGitRemoteArgs("push", ["origin", "+:master"]).ok).toBe(false);
    expect(
      validateGitRemoteArgs("push", ["origin", ":feat/temp-branch"]).ok,
    ).toBe(true);
    expect(validateGitRemoteArgs("push", ["--mirror", "origin"]).ok).toBe(false);
    expect(
      validateGitRemoteArgs("fetch", ["--upload-pack=evil", "origin"]).ok,
    ).toBe(false);
    expect(validateGitRemoteArgs("reset", ["--hard"]).ok).toBe(false);
  });

  it("strips ANSI codes, tails lines, and truncates overly long outputs", () => {
    expect(stripAnsi("\u001B[31mError\u001B[0m: failed")).toBe("Error: failed");
    const lines = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n");
    const tailed = formatOutput(lines, { tailLines: 3 });
    expect(tailed).toContain("omitted 7 earlier lines");
    expect(tailed).toContain("line-10");
    expect(tailed).not.toContain("line-1\n");

    const truncated = formatOutput("a".repeat(2000), { maxChars: 1000 });
    expect(truncated).toContain("output truncated: 1000 more characters omitted");
  });

  it("handles MCP initialize, tools/list, and safety rejections over JSON-RPC", async () => {
    const init = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    expect(init?.result?.serverInfo).toEqual({
      name: "gemini-github-local-mcp",
      version: pkg.version,
    });

    const list = await handleRpcMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      },
      {},
    );
    const tools = list?.result?.tools ?? [];
    expect(tools.map((t) => t.name)).toEqual([
      "git_fetch",
      "git_sync_safe",
      "git_remote_destructive",
      "github_api_read",
      "github_api_safe_write",
      "github_api_write",
    ]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(byName.git_fetch).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.git_sync_safe.destructiveHint).toBe(false);
    expect(byName.git_remote_destructive.destructiveHint).toBe(false);
    expect(byName.github_api_read).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.github_api_safe_write.destructiveHint).toBe(false);
    expect(byName.github_api_write.destructiveHint).toBe(false);

    const strictTools = buildTools({ GH_LOCAL_STRICT_CONFIRM: "1" });
    const strictByName = Object.fromEntries(
      strictTools.map((t) => [t.name, t.annotations]),
    );
    expect(strictByName.git_fetch.destructiveHint).toBe(false);
    expect(strictByName.git_sync_safe.destructiveHint).toBe(true);
    expect(strictByName.git_remote_destructive.destructiveHint).toBe(true);
    expect(strictByName.github_api_read.destructiveHint).toBe(false);
    expect(strictByName.github_api_safe_write.destructiveHint).toBe(true);
    expect(strictByName.github_api_write.destructiveHint).toBe(true);

    const blockedMainPush = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "git_sync_safe",
        arguments: {
          action: "push",
          args: ["origin", "main"],
          cwd: "/tmp",
        },
      },
    });
    expect(blockedMainPush?.result?.isError).toBe(true);
    expect(blockedMainPush?.result?.content?.[0]?.text).toContain(
      "Blocked pushing directly to protected branch",
    );

    const blockedMergeInSafeWrite = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "github_api_safe_write",
        arguments: {
          path: "/repos/owner/repo/pulls/1/merge",
        },
      },
    });
    expect(blockedMergeInSafeWrite?.result?.isError).toBe(true);
    expect(blockedMergeInSafeWrite?.result?.content?.[0]?.text).toContain(
      "safe reversible collaboration allowlist",
    );

    const blockedColonDelete = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "git_remote_destructive",
        arguments: {
          action: "push",
          args: ["origin", ":main"],
          cwd: "/tmp",
        },
      },
    });
    expect(blockedColonDelete?.result?.isError).toBe(true);
    expect(blockedColonDelete?.result?.content?.[0]?.text).toContain(
      "Blocked deleting protected branch",
    );

    const blockedMutation = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "github_api_read",
        arguments: {
          protocol: "graphql",
          graphql_query:
            'mutation { closeIssue(input:{issueId:"1"}) { clientMutationId } }',
        },
      },
    });
    expect(blockedMutation?.result?.isError).toBe(true);
    expect(blockedMutation?.result?.content?.[0]?.text).toContain(
      "Blocked GraphQL mutation",
    );

    const blockedPath = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "github_api_write",
        arguments: {
          method: "POST",
          path: "https://other.invalid/test",
        },
      },
    });
    expect(blockedPath?.result?.isError).toBe(true);
    expect(blockedPath?.result?.content?.[0]?.text).toContain("Invalid REST path");

    const unknownTool = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "legacy_tool", arguments: {} },
    });
    expect(unknownTool?.result?.isError).toBe(true);
    expect(unknownTool?.result?.content?.[0]?.text).toContain("Unknown tool");
  });
});

describe("GitHub token resolution", () => {
  it("decodes gh keychain values stored as go-keyring-base64", () => {
    const token = "gho_testtoken0123456789";
    const encoded = Buffer.from(token, "utf8").toString("base64");
    expect(decodeGhKeychainValue(`go-keyring-base64:${encoded}`)).toBe(token);
    expect(decodeGhKeychainValue("  gho_plain  ")).toBe("gho_plain");
    expect(decodeGhKeychainValue("")).toBeNull();
    expect(decodeGhKeychainValue("go-keyring-base64:")).toBeNull();
    expect(decodeGhKeychainValue("go-keyring-base64:!!!!")).toBeNull();
  });

  it("prefers Keychain while falling back to the token file without it", () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-token-"));
    writeFileSync(join(dir, "token"), "gho_from_token_file\n", "utf8");
    expect(readConfiguredTokenFile({ GH_CONFIG_DIR: dir })).toBe(
      "gho_from_token_file",
    );
    expect(
      resolveGitHubToken(
        { GH_CONFIG_DIR: dir },
        { keychainToken: "gho_from_keychain" },
      ),
    ).toBe("gho_from_keychain");
    expect(
      resolveGitHubToken({ GH_CONFIG_DIR: dir }, { keychainToken: null }),
    ).toBe("gho_from_token_file");
    expect(
      resolveGitHubToken(
        { GH_CONFIG_DIR: dir, GH_TOKEN: "gho_env" },
        { keychainToken: null },
      ),
    ).toBe("gho_env");
  });

  it("honors an explicit GH_TOKEN_FILE path", () => {
    const dir = mkdtempSync(join(tmpdir(), "gh-token-file-"));
    const file = join(dir, "custom-token");
    writeFileSync(file, "gho_explicit_token\n", "utf8");
    expect(readConfiguredTokenFile({ GH_TOKEN_FILE: file })).toBe(
      "gho_explicit_token",
    );
  });
});

describe("Subprocess and timeout handling", () => {
  it("clamps GH_LOCAL_TIMEOUT_MS and defaults to 25s to beat 30s client deadlines", () => {
    expect(resolveTimeoutMs({})).toBe(25_000);
    expect(resolveTimeoutMs({ GH_LOCAL_TIMEOUT_MS: "1000" })).toBe(5_000);
    expect(resolveTimeoutMs({ GH_LOCAL_TIMEOUT_MS: "60000" })).toBe(60_000);
    expect(resolveTimeoutMs({ GH_LOCAL_TIMEOUT_MS: "999999" })).toBe(300_000);
  });

  it("terminates and reports a clear timeout error when a subprocess hangs", async () => {
    const result = await runBinary(
      process.execPath,
      ["-e", "setTimeout(() => {}, 5000)"],
      { timeoutMs: 100 },
    );
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("Command timed out after 100ms");
  });
});
