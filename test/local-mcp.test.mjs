import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  formatOutput,
  handleRpcMessage,
  isTrustedRedirectUrl,
  parseGhHostsYamlToken,
  parseGitCredentialPassword,
  SERVER_INFO,
  stripAnsi,
  validateGitHubApiArgs,
  validateGitRemoteArgs,
} from "../scripts/gh-local-mcp.mjs";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

describe("gh-local-mcp", () => {
  it("loads server version dynamically from package.json", () => {
    expect(SERVER_INFO.name).toBe("gemini-github-local-mcp");
    expect(SERVER_INFO.version).toBe(pkg.version);
  });

  it("validates github_api_read and github_api_write arguments", () => {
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
    expect(
      validateGitHubApiArgs(
        { method: "POST", path: "/repos/owner/repo/pulls", body: { title: "Demo" } },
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

    const list = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const tools = list?.result?.tools ?? [];
    expect(tools.map((t) => t.name)).toEqual([
      "git_remote",
      "github_api_read",
      "github_api_write",
    ]);
    expect(tools[1].annotations?.readOnlyHint).toBe(true);
    expect(tools[1].annotations?.destructiveHint).toBe(false);
    expect(tools[2].annotations?.destructiveHint).toBe(true);

    const blockedColonDelete = await handleRpcMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "git_remote",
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
