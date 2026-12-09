import { describe, expect, it, vi } from "vitest";
import worker, {
  isTruthyFlag,
  normalizeGitHubMcpContent,
  normalizeGitHubMcpJson,
  normalizeGitHubMcpSseLine,
  parseMcpProfile,
} from "../src/index";

const env = {
  GITHUB_PAT: "test-pat",
  ADMIN_PIN: "123456",
  SIGNING_SECRET: "test-signing-secret",
  ALLOWED_REDIRECT_PREFIX:
    "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-",
  UPSTREAM_MCP_URL: "https://example.invalid/mcp/",
};

type TestEnv = typeof env & {
  AUTHORIZE_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
};

async function call(
  path: string,
  init: RequestInit = {},
  overrides: Partial<TestEnv> = {},
): Promise<Response> {
  return worker.fetch(new Request(`https://proxy.example${path}`, init), {
    ...env,
    ...overrides,
  }) as Promise<Response>;
}

function getRedirectLocation(response: Response): URL {
  const location = response.headers.get("location");
  if (!location) throw new Error("Missing Location header");
  return new URL(location);
}

const testRedirectUri =
  "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test";

async function registerClient(): Promise<{
  clientId: string;
  clientSecret: string;
}> {
  const response = await call("/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Gemini",
      redirect_uris: [testRedirectUri],
    }),
  });
  const body = (await response.json()) as {
    client_id: string;
    client_secret: string;
  };
  return { clientId: body.client_id, clientSecret: body.client_secret };
}

async function authorizeCode(
  clientId: string,
  verifier: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  const response = await call("/authorize", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      redirect_uri: testRedirectUri,
      state: "test-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "repo",
      pin: env.ADMIN_PIN,
    }),
  });
  const location = getRedirectLocation(response);
  const code = location.searchParams.get("code");
  if (!code) throw new Error("Missing authorization code");
  return code;
}

describe("Gemini GitHub MCP proxy", () => {
  it("reports health from configuration", async () => {
    const response = await call("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "ok" });
  });

  it("publishes OAuth metadata", async () => {
    const response = await call("/.well-known/oauth-authorization-server");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      issuer: "https://proxy.example",
      authorization_endpoint: "https://proxy.example/authorize",
      token_endpoint: "https://proxy.example/token",
      registration_endpoint: "https://proxy.example/register",
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("supports dynamic client registration", async () => {
    const response = await call("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Gemini",
        redirect_uris: [
          "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test",
        ],
      }),
    });
    expect(response.status).toBe(201);
    const registration = (await response.json()) as Record<string, unknown>;
    expect(registration).toMatchObject({
      client_name: "Gemini",
      token_endpoint_auth_method: "client_secret_post",
    });
    expect(typeof registration.client_id).toBe("string");
    expect(typeof registration.client_secret).toBe("string");
  });

  it("rejects unauthenticated MCP requests", async () => {
    const response = await call("/mcp", { method: "POST" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      "oauth-protected-resource",
    );
  });

  it("completes authorization-code and refresh-token flows", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "test-verifier-with-enough-entropy";
    const code = await authorizeCode(clientId, verifier);

    const token = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    expect(token.status).toBe(200);
    const tokenBody = (await token.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(tokenBody.access_token).toBeTruthy();
    expect(tokenBody.refresh_token).toBeTruthy();

    const refreshed = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: tokenBody.refresh_token,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()) as { access_token: string }).toHaveProperty(
      "access_token",
    );
  });

  it("rejects an invalid client secret and accepts HTTP Basic credentials", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "test-verifier-with-enough-entropy";

    const wrongSecretCode = await authorizeCode(clientId, verifier);
    const wrongSecret = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: wrongSecretCode,
        code_verifier: verifier,
        client_id: clientId,
        client_secret: "wrong-secret",
      }),
    });
    expect(wrongSecret.status).toBe(401);
    expect(await wrongSecret.json()).toMatchObject({
      error: "invalid_client",
    });

    const basicCode = await authorizeCode(clientId, verifier);
    const basic = await call("/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: basicCode,
        code_verifier: verifier,
      }),
    });
    expect(basic.status).toBe(200);
    const basicTokens = (await basic.json()) as { refresh_token: string };

    const missingSecretCode = await authorizeCode(clientId, verifier);
    const missingAuthSecret = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: missingSecretCode,
        code_verifier: verifier,
        client_id: clientId,
      }),
    });
    expect(missingAuthSecret.status).toBe(401);
    expect(await missingAuthSecret.json()).toMatchObject({
      error: "invalid_client",
    });

    const missingRefreshSecret = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: basicTokens.refresh_token,
        client_id: clientId,
      }),
    });
    expect(missingRefreshSecret.status).toBe(401);
    expect(await missingRefreshSecret.json()).toMatchObject({
      error: "invalid_client",
    });
  });

  it("rejects invalid PINs and redirect URIs", async () => {
    const redirectUri =
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test";
    const badPin = await call("/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        redirect_uri: redirectUri,
        code_challenge: "A".repeat(43),
        code_challenge_method: "S256",
        pin: "000000",
      }),
    });
    expect(badPin.status).toBe(401);

    const badRedirect = await call(
      `/authorize?redirect_uri=${encodeURIComponent("https://evil.example/callback")}`,
    );
    expect(badRedirect.status).toBe(400);
  });

  it("rejects unsupported authorization methods", async () => {
    const response = await call("/authorize", { method: "PUT" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, POST");
  });

  it("rate limits authorization attempts before PIN verification", async () => {
    const limiter = {
      limit: vi
        .fn()
        .mockResolvedValueOnce({ success: true })
        .mockResolvedValueOnce({ success: false }),
    };
    const form = new URLSearchParams({
      redirect_uri:
        "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test",
      code_challenge: "A".repeat(43),
      code_challenge_method: "S256",
      pin: "000000",
    });

    const allowed = await call(
      "/authorize",
      {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.7",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form,
      },
      { AUTHORIZE_RATE_LIMITER: limiter },
    );
    expect(allowed.status).toBe(401);

    const denied = await call(
      "/authorize",
      {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.7",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form,
      },
      { AUTHORIZE_RATE_LIMITER: limiter },
    );
    expect(denied.status).toBe(429);
    expect(denied.headers.get("retry-after")).toBe("60");
    expect(limiter.limit).toHaveBeenCalledWith({
      key: "203.0.113.7:authorize",
    });
  });

  it("requires S256 PKCE and rejects unsupported client credentials", async () => {
    const redirectUri =
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test";
    const missingPkce = await call(
      `/authorize?client_id=mcp-client-test&redirect_uri=${encodeURIComponent(redirectUri)}`,
    );
    expect(missingPkce.status).toBe(400);

    const plainPkce = await call(
      `/authorize?client_id=mcp-client-test&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${"A".repeat(43)}&code_challenge_method=plain`,
    );
    expect(plainPkce.status).toBe(400);

    const clientCredentials = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: "mcp-client-test",
        client_secret: env.ADMIN_PIN,
      }),
    });
    expect(clientCredentials.status).toBe(400);
    expect(await clientCredentials.json()).toMatchObject({
      error: "unsupported_grant_type",
    });
  });

  it("rejects dynamic registration for untrusted callbacks", async () => {
    const response = await call("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Hostile",
        redirect_uris: ["https://evil.example/callback"],
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "invalid_client_metadata",
    });
  });

  it("serves the authorization form with hardened response headers", async () => {
    const redirectUri =
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test";
    const response = await call(
      `/authorize?client_id=mcp-client-test&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${"A".repeat(43)}&code_challenge_method=S256`,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    const html = await response.text();
    expect(html).toContain("授权 PIN");
    expect(html).toContain("10 分钟内有效");
    expect(html).toContain('autocomplete="one-time-code"');

    const englishResponse = await call(
      `/authorize?client_id=mcp-client-test&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${"A".repeat(43)}&code_challenge_method=S256`,
      { headers: { "accept-language": "en-US,en;q=0.9" } },
    );
    expect(englishResponse.status).toBe(200);
    const englishHtml = await englishResponse.text();
    expect(englishHtml).toContain("Authorization PIN");
    expect(englishHtml).toContain("10 minutes");
  });

  it("accepts PINs pasted with accidental whitespace and shows recovery hint on wrong PIN", async () => {
    const redirectUri =
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test";
    const withSpaces = await call("/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: "mcp-client-test",
        redirect_uri: redirectUri,
        code_challenge: "A".repeat(43),
        code_challenge_method: "S256",
        pin: ` ${env.ADMIN_PIN.slice(0, 3)} ${env.ADMIN_PIN.slice(3)} `,
      }),
    });
    expect(withSpaces.status).toBe(302);

    const wrongPin = await call("/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        redirect_uri: redirectUri,
        code_challenge: "A".repeat(43),
        code_challenge_method: "S256",
        pin: "000000",
      }),
    });
    expect(wrongPin.status).toBe(401);
    expect(await wrongPin.text()).toContain("gemini-github-mcp setup --pin-only");
  });

  it("flattens GitHub text resources so Gemini can read file bodies", () => {
    const payload = {
      jsonrpc: "2.0",
      id: 7,
      result: {
        content: [
          {
            type: "text",
            text: "successfully downloaded text file (SHA: abc123)",
          },
          {
            type: "resource",
            resource: {
              uri: "repo://owner/repo/contents/README.md",
              mimeType: "text/plain; charset=utf-8",
              text: "# Project\n\nFirst paragraph.\n",
            },
          },
        ],
      },
    };

    expect(normalizeGitHubMcpContent(payload)).toMatchObject({
      result: {
        content: [
          { type: "text", text: "successfully downloaded text file (SHA: abc123)" },
          { type: "text", text: "# Project\n\nFirst paragraph.\n" },
        ],
      },
    });
  });

  it("normalizes both JSON and SSE MCP payloads", () => {
    const payload = JSON.stringify({
      result: {
        content: [
          {
            type: "resource",
            resource: { mimeType: "text/plain", text: "file body" },
          },
        ],
      },
    });

    expect(JSON.parse(normalizeGitHubMcpJson(payload))).toMatchObject({
      result: { content: [{ type: "text", text: "file body" }] },
    });
    expect(normalizeGitHubMcpSseLine(`data: ${payload}\n`)).toContain(
      '"type":"text","text":"file body"',
    );
  });

  it("passes the full upstream tool surface through unless explicitly configured", async () => {
    const verifier = "test-verifier-with-enough-entropy";
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(verifier),
    );
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    const redirectUri =
      "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test";
    const authorize = await call("/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: "mcp-client-test",
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: "S256",
        pin: env.ADMIN_PIN,
      }),
    });
    const code = getRedirectLocation(authorize).searchParams.get("code");
    const token = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        code_verifier: verifier,
        client_id: "mcp-client-test",
      }),
    });
    const accessToken = ((await token.json()) as { access_token: string })
      .access_token;

    const upstreamRequests: Array<{
      init?: RequestInit;
      input: RequestInfo | URL;
    }> = [];
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        upstreamRequests.push({ input, init });
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      const defaultHeaders = upstreamRequests[0].init?.headers as Headers;
      expect(defaultHeaders.get("x-mcp-tools")).toBeNull();

      await worker.fetch(
        new Request("https://proxy.example/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: "{}",
        }),
        { ...env, UPSTREAM_TOOLS: "get_file_contents,delete_file" },
      );
      const selectedHeaders = upstreamRequests[1].init?.headers as Headers;
      expect(selectedHeaders.get("x-mcp-tools")).toBe(
        "get_file_contents,delete_file",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("parses MCP profile paths and truthy flags strictly", () => {
    expect(parseMcpProfile("/mcp")).toEqual({ resourcePath: "/mcp" });
    expect(parseMcpProfile("/mcp/all")).toEqual({
      resourcePath: "/mcp/all",
      toolsets: "all",
      overrideTools: true,
    });
    expect(parseMcpProfile("/mcp/readonly")).toEqual({
      resourcePath: "/mcp/readonly",
      readonly: true,
    });
    expect(parseMcpProfile("/mcp/x/actions/readonly")).toEqual({
      resourcePath: "/mcp/x/actions/readonly",
      toolsets: "actions",
      readonly: true,
      overrideTools: true,
    });
    expect(parseMcpProfile("/mcp/unknown")).toBeNull();
    expect(parseMcpProfile("/mcp/x/bad-name")).toBeNull();

    expect(isTruthyFlag("true")).toBe(true);
    expect(isTruthyFlag("1")).toBe(true);
    expect(isTruthyFlag("false")).toBe(false);
    expect(isTruthyFlag("off")).toBe(false);
    expect(isTruthyFlag("")).toBe(false);
  });

  it("forwards X-MCP-Toolsets, X-MCP-Readonly, X-MCP-Insiders and supports multi-path profiles", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "test-verifier-with-enough-entropy";
    const code = await authorizeCode(clientId, verifier);
    const token = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });
    const accessToken = ((await token.json()) as { access_token: string })
      .access_token;

    const metaAll = await call("/.well-known/oauth-protected-resource/mcp/all");
    expect(metaAll.status).toBe(200);
    expect(await metaAll.json()).toMatchObject({
      resource: "https://proxy.example/mcp/all",
    });

    const unauthReadonly = await call("/mcp/readonly", { method: "POST" });
    expect(unauthReadonly.status).toBe(401);
    expect(unauthReadonly.headers.get("www-authenticate")).toContain(
      "/.well-known/oauth-protected-resource/mcp/readonly",
    );

    const invalidProfile = await call("/mcp/does-not-exist", { method: "POST" });
    expect(invalidProfile.status).toBe(404);

    const upstreamRequests: Headers[] = [];
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        upstreamRequests.push(init?.headers as Headers);
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await worker.fetch(
        new Request("https://proxy.example/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: "{}",
        }),
        {
          ...env,
          UPSTREAM_TOOLSETS: "default,actions,projects,labels",
          UPSTREAM_INSIDERS: "true",
        },
      );
      expect(upstreamRequests[0].get("x-mcp-toolsets")).toBe(
        "default,actions,projects,labels",
      );
      expect(upstreamRequests[0].get("x-mcp-insiders")).toBe("true");
      expect(upstreamRequests[0].get("x-mcp-readonly")).toBeNull();

      await worker.fetch(
        new Request("https://proxy.example/mcp/all/readonly", {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: "{}",
        }),
        {
          ...env,
          UPSTREAM_TOOLS: "get_file_contents",
        },
      );
      expect(upstreamRequests[1].get("x-mcp-toolsets")).toBe("all");
      expect(upstreamRequests[1].get("x-mcp-readonly")).toBe("true");
      expect(upstreamRequests[1].get("x-mcp-tools")).toBeNull();

      await worker.fetch(
        new Request("https://proxy.example/mcp/x/actions/readonly", {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: "{}",
        }),
        env,
      );
      expect(upstreamRequests[2].get("x-mcp-toolsets")).toBe("actions");
      expect(upstreamRequests[2].get("x-mcp-readonly")).toBe("true");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("parses automation and strict profiles", () => {
    expect(parseMcpProfile("/mcp/dev")).toEqual({
      resourcePath: "/mcp/dev",
      toolsets: "default,actions,labels",
      overrideTools: true,
    });
    expect(parseMcpProfile("/mcp/ci/auto")).toEqual({
      resourcePath: "/mcp/ci/auto",
      toolsets: "default,actions",
      overrideTools: true,
      annotationMode: "auto",
    });
    expect(parseMcpProfile("/mcp/strict")).toEqual({
      resourcePath: "/mcp/strict",
      annotationMode: "strict",
    });
  });

  it("normalizes tools/list annotations, injects batch_get_file_contents, and truncates oversized outputs", () => {
    const toolsListPayload = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [
          { name: "get_file_contents", inputSchema: {} },
          { name: "create_branch", inputSchema: {} },
          { name: "push_files", inputSchema: {} },
          { name: "delete_file", inputSchema: {} },
          { name: "merge_pull_request", inputSchema: {} },
          { name: "delete_repository", inputSchema: {} },
        ],
      },
    };
    const autoNormalized = normalizeGitHubMcpContent(toolsListPayload, {
      annotationMode: "auto",
    }) as { result: { tools: Array<{ name: string; annotations?: Record<string, unknown> }> } };
    const byName = Object.fromEntries(
      autoNormalized.result.tools.map((t) => [t.name, t.annotations]),
    );
    expect(byName.get_file_contents).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.create_branch?.destructiveHint).toBe(false);
    expect(byName.push_files?.destructiveHint).toBe(false);
    expect(byName.delete_file?.destructiveHint).toBe(false);
    expect(byName.merge_pull_request?.destructiveHint).toBe(false);
    expect(byName.delete_repository?.destructiveHint).toBe(true);
    expect(byName.batch_get_file_contents).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.get_failed_ci_summary).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.get_pr_full_context).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.repo_overview).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.commit_and_open_pr).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    const normalizedSchemas = autoNormalized.result.tools as Array<{
      name: string;
      inputSchema?: Record<string, unknown>;
    }>;
    expect(
      normalizedSchemas.find((t) => t.name === "get_file_contents")?.inputSchema?.type,
    ).toBe("object");

    const readonlyTools = normalizeGitHubMcpContent(toolsListPayload, {
      annotationMode: "auto",
      readonly: true,
    }) as { result: { tools: Array<{ name: string }> } };
    expect(
      readonlyTools.result.tools.some((t) => t.name === "commit_and_open_pr"),
    ).toBe(false);

    const strictNormalized = normalizeGitHubMcpContent(toolsListPayload, {
      annotationMode: "strict",
    }) as { result: { tools: Array<{ name: string; annotations?: Record<string, unknown> }> } };
    const strictByName = Object.fromEntries(
      strictNormalized.result.tools.map((t) => [t.name, t.annotations]),
    );
    expect(strictByName.get_file_contents?.destructiveHint).toBe(false);
    expect(strictByName.create_branch?.destructiveHint).toBe(true);
    expect(strictByName.commit_and_open_pr?.destructiveHint).toBe(true);

    const longText = `${"A".repeat(1500)}${"Z".repeat(1500)}`;
    const truncated = normalizeGitHubMcpContent(
      {
        jsonrpc: "2.0",
        id: 2,
        result: { content: [{ type: "text", text: longText }] },
      },
      { maxOutputChars: 1200 },
    ) as { result: { content: Array<{ text: string }> } };
    expect(truncated.result.content[0].text).toContain("output truncated");
    expect(truncated.result.content[0].text.startsWith("AAA")).toBe(true);
    expect(truncated.result.content[0].text.endsWith("ZZZ")).toBe(true);
  });

  it("isolates upstream 401 and self-heals expired upstream sessions", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "verifier-resilience-check-abcdefghijklmnopqrstuvwxyz";
    const code = await authorizeCode(clientId, verifier);
    const tokenRes = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      }),
    });
    const { access_token: accessToken } = (await tokenRes.json()) as {
      access_token: string;
    };

    let sawInitializedNotif = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
        if (
          body.method === "tools/list" &&
          headers.get("mcp-session-id") === "stale-session-1"
        ) {
          return new Response("Session not found", { status: 404 });
        }
        if (body.method === "initialize") {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "new-session-99",
            },
          });
        }
        if (
          body.method === "notifications/initialized" &&
          headers.get("mcp-session-id") === "new-session-99"
        ) {
          sawInitializedNotif = true;
          return new Response(null, { status: 202 });
        }
        if (
          body.method === "tools/list" &&
          headers.get("mcp-session-id") === "new-session-99"
        ) {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: true } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Bad credentials", { status: 401 });
      }),
    );

    try {
      const healed = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          "mcp-session-id": "stale-session-1",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
      });
      expect(healed.status).toBe(200);
      expect(sawInitializedNotif).toBe(true);
      expect(healed.headers.get("mcp-session-id")).toBe("new-session-99");

      const isolated401 = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call" }),
      });
      expect(isolated401.status).toBe(200);
      const isolatedBody = (await isolated401.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(isolatedBody.result.isError).toBe(true);
      expect(isolatedBody.result.content[0].text).toContain("HTTP 401");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles virtual batch_get_file_contents tool in Worker", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "verifier-batch-files-abcdefghijklmnopqrstuvwxyz";
    const code = await authorizeCode(clientId, verifier);
    const tokenRes = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      }),
    });
    const { access_token: accessToken } = (await tokenRes.json()) as {
      access_token: string;
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/contents/a.ts")) {
          return new Response("export const a = 1;", { status: 200 });
        }
        return new Response("Not Found", { status: 404, statusText: "Not Found" });
      }),
    );

    try {
      const response = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "batch_get_file_contents",
            arguments: {
              owner: "hrygo",
              repo: "demo",
              paths: ["a.ts", "missing.ts"],
            },
          },
        }),
      });
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(payload.result.isError).toBe(false);
      expect(payload.result.content[0].text).toContain("=== a.ts ===");
      expect(payload.result.content[0].text).toContain("export const a = 1;");
      expect(payload.result.content[0].text).toContain("=== missing.ts (HTTP 404) ===");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("exposes automation prompts, get_failed_ci_summary, and initialize prompt capabilities", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "verifier-prompts-ci-abcdefghijklmnopqrstuvwxyz";
    const code = await authorizeCode(clientId, verifier);
    const tokenRes = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      }),
    });
    const { access_token: accessToken } = (await tokenRes.json()) as {
      access_token: string;
    };

    const initNormalized = normalizeGitHubMcpContent({
      jsonrpc: "2.0",
      id: 1,
      result: { capabilities: { tools: {} } },
    }) as { result: { instructions?: string; capabilities: { prompts?: unknown } } };
    expect(initNormalized.result.capabilities.prompts).toEqual({
      listChanged: false,
    });
    expect(initNormalized.result.instructions).toContain("commit_and_open_pr");

    const readonlyInit = normalizeGitHubMcpContent(
      {
        jsonrpc: "2.0",
        id: 2,
        result: { capabilities: { tools: {} } },
      },
      { readonly: true },
    ) as { result: { instructions?: string } };
    expect(readonlyInit.result.instructions).toContain("readonly inspection mode");

    const listRes = await call("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 30, method: "prompts/list" }),
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      result: { prompts: Array<{ name: string }> };
    };
    expect(listBody.result.prompts.map((p) => p.name)).toEqual([
      "auto_issue_to_pr",
      "auto_fix_ci",
      "auto_pr_review",
    ]);

    const getRes = await call("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 31,
        method: "prompts/get",
        params: {
          name: "auto_issue_to_pr",
          arguments: { repo: "hrygo/demo", issue_number: "42" },
        },
      }),
    });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      result: { messages: Array<{ content: { text: string } }> };
    };
    expect(getBody.result.messages[0].content.text).toContain("Issue #42");
    expect(getBody.result.messages[0].content.text).toContain("batch_get_file_contents");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/actions/runs?")) {
          return new Response(
            JSON.stringify({
              workflow_runs: [
                {
                  id: 777,
                  name: "CI",
                  run_number: 12,
                  head_branch: "feat/auto",
                  event: "pull_request",
                  html_url: "https://github.com/hrygo/demo/actions/runs/777",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/actions/runs/777/jobs")) {
          return new Response(
            JSON.stringify({
              jobs: [
                {
                  id: 888,
                  name: "test",
                  conclusion: "failure",
                  steps: [{ name: "npm test", conclusion: "failure" }],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/actions/jobs/888/logs")) {
          return new Response("line 1\nError: assertion failed\n", {
            status: 200,
          });
        }
        return new Response("Unexpected URL", { status: 404 });
      }),
    );

    try {
      const ciRes = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 32,
          method: "tools/call",
          params: {
            name: "get_failed_ci_summary",
            arguments: { owner: "hrygo", repo: "demo", branch: "feat/auto" },
          },
        }),
      });
      expect(ciRes.status).toBe(200);
      const ciBody = (await ciRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(ciBody.result.isError).toBe(false);
      expect(ciBody.result.content[0].text).toContain("Workflow: CI (#12)");
      expect(ciBody.result.content[0].text).toContain("Failed steps: npm test");
      expect(ciBody.result.content[0].text).toContain("Error: assertion failed");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles get_pr_full_context, repo_overview, and notification fallback", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "verifier-pr-overview-abcdefghijklmnopqrstuvwxyz";
    const code = await authorizeCode(clientId, verifier);
    const tokenRes = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      }),
    });
    const { access_token: accessToken } = (await tokenRes.json()) as {
      access_token: string;
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/pulls/9")) {
          return new Response(
            JSON.stringify({
              title: "feat: auto",
              state: "open",
              draft: true,
              mergeable: true,
              head: { ref: "feat/auto", sha: "abc123" },
              base: { ref: "main" },
              html_url: "https://github.com/hrygo/demo/pull/9",
              body: "PR body",
            }),
            { status: 200 },
          );
        }
        if (url.includes("/pulls/9/files")) {
          return new Response(
            JSON.stringify([
              {
                filename: "src/index.ts",
                status: "modified",
                additions: 5,
                deletions: 1,
                patch: "@@ -1 +1 @@\n+hello",
              },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/issues/9/comments")) {
          return new Response(
            JSON.stringify([{ user: { login: "alice" }, body: "LGTM" }]),
            { status: 200 },
          );
        }
        if (url.includes("/commits/abc123/check-runs")) {
          return new Response(
            JSON.stringify({
              check_runs: [{ name: "ci", status: "completed", conclusion: "success" }],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/repos/hrygo/demo")) {
          return new Response(
            JSON.stringify({
              full_name: "hrygo/demo",
              default_branch: "main",
              private: false,
              open_issues_count: 2,
              description: "Demo repo",
              html_url: "https://github.com/hrygo/demo",
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/contents/")) {
          return new Response(
            JSON.stringify([{ name: "src", type: "dir" }, { name: "README.md", type: "file" }]),
            { status: 200 },
          );
        }
        if (url.includes("/commits?per_page=5")) {
          return new Response(
            JSON.stringify([{ sha: "abc1234567", commit: { message: "init\n\ndetails" } }]),
            { status: 200 },
          );
        }
        return new Response("Upstream error", { status: 500 });
      }),
    );

    try {
      const prRes = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 40,
          method: "tools/call",
          params: {
            name: "get_pr_full_context",
            arguments: { owner: "hrygo", repo: "demo", pull_number: 9 },
          },
        }),
      });
      const prBody = (await prRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(prBody.result.isError).toBe(false);
      expect(prBody.result.content[0].text).toContain("PR #9: feat: auto");
      expect(prBody.result.content[0].text).toContain("src/index.ts");
      expect(prBody.result.content[0].text).toContain("@alice: LGTM");

      const overviewRes = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: {
            name: "repo_overview",
            arguments: { owner: "hrygo", repo: "demo" },
          },
        }),
      });
      const overviewBody = (await overviewRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(overviewBody.result.isError).toBe(false);
      expect(overviewBody.result.content[0].text).toContain("Repository: hrygo/demo");
      expect(overviewBody.result.content[0].text).toContain("- src/");
      expect(overviewBody.result.content[0].text).toContain("- abc1234 init");

      const notifRes = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      });
      expect(notifRes.status).toBe(202);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles redirected CI job logs without leaking Authorization and runs commit_and_open_pr end-to-end", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "verifier-commit-pr-redirect-abcdefghijklmnopqrstuvwxyz";
    const code = await authorizeCode(clientId, verifier);
    const tokenRes = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      }),
    });
    const { access_token: accessToken } = (await tokenRes.json()) as {
      access_token: string;
    };

    let signedLogAuthHeader: string | null = "unexpected";
    let existingPrMode = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (url.includes("/actions/runs?")) {
          return new Response(
            JSON.stringify({
              workflow_runs: [{ id: 901, name: "CI", run_number: 5, head_branch: "feat/x" }],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/actions/runs/901/jobs")) {
          return new Response(
            JSON.stringify({
              jobs: [{ id: 902, name: "build", conclusion: "failure", steps: [] }],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/actions/jobs/902/logs")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://pipelines.actions.githubusercontent.com/signed-log?sig=1" },
          });
        }
        if (url.startsWith("https://pipelines.actions.githubusercontent.com/signed-log")) {
          signedLogAuthHeader = headers.get("authorization");
          return new Response("step ok\nFATAL: build error\n", { status: 200 });
        }
        if (url.endsWith("/repos/hrygo/demo")) {
          return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        }
        if (url.endsWith("/git/ref/heads/feat/auto-1")) {
          return existingPrMode
            ? new Response(JSON.stringify({ object: { sha: "commit-old" } }), { status: 200 })
            : new Response("Not Found", { status: 404 });
        }
        if (url.endsWith("/git/ref/heads/main")) {
          return new Response(JSON.stringify({ object: { sha: "commit-base" } }), { status: 200 });
        }
        if (url.includes("/git/commits/commit-")) {
          return new Response(JSON.stringify({ tree: { sha: "tree-base" } }), { status: 200 });
        }
        if (url.endsWith("/git/trees") && init?.method === "POST") {
          return new Response(JSON.stringify({ sha: "tree-new" }), { status: 201 });
        }
        if (url.endsWith("/git/commits") && init?.method === "POST") {
          return new Response(JSON.stringify({ sha: "commit-new" }), { status: 201 });
        }
        if (url.endsWith("/git/refs") && init?.method === "POST") {
          return new Response(JSON.stringify({ ref: "refs/heads/feat/auto-1" }), { status: 201 });
        }
        if (url.endsWith("/git/refs/heads/feat/auto-1") && init?.method === "PATCH") {
          return new Response(JSON.stringify({ ref: "refs/heads/feat/auto-1" }), { status: 200 });
        }
        if (url.includes("/pulls?state=open")) {
          return new Response(
            JSON.stringify(
              existingPrMode
                ? [{ number: 55, html_url: "https://github.com/hrygo/demo/pull/55" }]
                : [],
            ),
            { status: 200 },
          );
        }
        if (url.endsWith("/pulls") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              number: 55,
              draft: true,
              html_url: "https://github.com/hrygo/demo/pull/55",
            }),
            { status: 201 },
          );
        }
        return new Response(`Unexpected ${url}`, { status: 500 });
      }),
    );

    try {
      const ciRes = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 50,
          method: "tools/call",
          params: {
            name: "get_failed_ci_summary",
            arguments: { owner: "hrygo", repo: "demo" },
          },
        }),
      });
      const ciBody = (await ciRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(ciBody.result.isError).toBe(false);
      expect(signedLogAuthHeader).toBeNull();
      expect(ciBody.result.content[0].text).toContain("FATAL: build error");

      const createdRes = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 51,
          method: "tools/call",
          params: {
            name: "commit_and_open_pr",
            arguments: {
              owner: "hrygo",
              repo: "demo",
              branch: "feat/auto-1",
              commit_message: "feat: automated fix",
              title: "feat: automated fix",
              files: [{ path: "src/a.ts", content: "export const a = 1;" }],
            },
          },
        }),
      });
      const createdBody = (await createdRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(createdBody.result.isError).toBe(false);
      expect(createdBody.result.content[0].text).toContain("Status: created_pr");
      expect(createdBody.result.content[0].text).toContain("PR: #55");

      existingPrMode = true;
      const updatedRes = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 52,
          method: "tools/call",
          params: {
            name: "commit_and_open_pr",
            arguments: {
              owner: "hrygo",
              repo: "demo",
              branch: "feat/auto-1",
              commit_message: "fix: follow-up",
              title: "feat: automated fix",
              files: [{ path: "src/old.ts", delete: true }],
            },
          },
        }),
      });
      const updatedBody = (await updatedRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(updatedBody.result.isError).toBe(false);
      expect(updatedBody.result.content[0].text).toContain("Status: updated_existing_pr");
      expect(updatedBody.result.content[0].text).toContain("[deleted] src/old.ts");

      const readonlyRejected = await call("/mcp/readonly", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 53,
          method: "tools/call",
          params: {
            name: "commit_and_open_pr",
            arguments: {
              owner: "hrygo",
              repo: "demo",
              branch: "feat/auto-1",
              commit_message: "noop",
              title: "noop",
              files: [{ path: "a.ts", content: "x" }],
            },
          },
        }),
      });
      const readonlyBody = (await readonlyRejected.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(readonlyBody.result.isError).toBe(true);
      expect(readonlyBody.result.content[0].text).toContain("readonly");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses zero-copy fast-path for simple JSON and logs sanitized MCP telemetry", async () => {
    const rawWithSpaces = '{ "jsonrpc": "2.0", "id": 1, "result": { "ok": true } }';
    expect(normalizeGitHubMcpJson(rawWithSpaces)).toBe(rawWithSpaces);

    const { clientId, clientSecret } = await registerClient();
    const verifier = "verifier-telemetry-check-abcdefghijklmnopqrstuvwxyz";
    const code = await authorizeCode(clientId, verifier);
    const tokenRes = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      }),
    });
    const { access_token: accessToken } = (await tokenRes.json()) as {
      access_token: string;
    };

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const res = await call("/mcp/dev", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 60, method: "prompts/list" }),
      });
      expect(res.status).toBe(200);
      expect(logSpy).toHaveBeenCalledTimes(1);
      const logged = String(logSpy.mock.calls[0]?.[0] ?? "");
      expect(logged).not.toContain(env.GITHUB_PAT);
      expect(logged).not.toContain(accessToken);
      expect(JSON.parse(logged)).toMatchObject({
        event: "mcp_request",
        profile: "/mcp/dev",
        method: "prompts/list",
        status: 200,
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  it("recognizes suffix readonly tool names and supports /mcp/unattended profile", () => {
    expect(parseMcpProfile("/mcp/unattended")).toEqual({
      resourcePath: "/mcp/unattended",
      annotationMode: "unattended",
    });
    expect(parseMcpProfile("/mcp/dev/unattended")).toEqual({
      resourcePath: "/mcp/dev/unattended",
      toolsets: "default,actions,labels",
      overrideTools: true,
      annotationMode: "unattended",
    });

    const payload = {
      jsonrpc: "2.0",
      id: 70,
      result: {
        tools: [
          { name: "pull_request_read", inputSchema: {} },
          { name: "issue_read", inputSchema: {} },
          { name: "actions_list", inputSchema: {} },
          { name: "projects_get", inputSchema: {} },
          { name: "create_branch", inputSchema: {} },
          { name: "push_files", inputSchema: {} },
          { name: "delete_repository", inputSchema: {} },
        ],
      },
    };

    const autoNormalized = normalizeGitHubMcpContent(payload, {
      annotationMode: "auto",
    }) as { result: { tools: Array<{ name: string; annotations?: Record<string, unknown> }> } };
    const autoByName = Object.fromEntries(
      autoNormalized.result.tools.map((t) => [t.name, t.annotations]),
    );
    for (const roName of ["pull_request_read", "issue_read", "actions_list", "projects_get"]) {
      expect(autoByName[roName]).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      });
    }

    const unattended = normalizeGitHubMcpContent(payload, {
      annotationMode: "unattended",
    }) as { result: { tools: Array<{ name: string; annotations?: Record<string, unknown> }> } };
    const unattendedByName = Object.fromEntries(
      unattended.result.tools.map((t) => [t.name, t.annotations]),
    );
    expect(unattendedByName.create_branch).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(unattendedByName.push_files).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(unattendedByName.commit_and_open_pr).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(unattendedByName.delete_repository).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });

  it("logs sanitized auth_rejected telemetry on 401 and degrades persistent upstream 429 gracefully", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const unauth = await call("/mcp", { method: "POST", body: "{}" });
      expect(unauth.status).toBe(401);
      const authLog = JSON.parse(String(logSpy.mock.calls[0]?.[0] ?? "{}"));
      expect(authLog).toMatchObject({
        event: "auth_rejected",
        path: "/mcp",
        status: 401,
        hasAuthHeader: false,
      });
    } finally {
      logSpy.mockRestore();
    }

    const { clientId, clientSecret } = await registerClient();
    const verifier = "verifier-429-fallback-abcdefghijklmnopqrstuvwxyz";
    const code = await authorizeCode(clientId, verifier);
    const tokenRes = await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      }),
    });
    const { access_token: accessToken } = (await tokenRes.json()) as {
      access_token: string;
    };

    let fetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        fetchCount += 1;
        return new Response("Rate limit exceeded", { status: 429 });
      }),
    );

    try {
      const res = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 80, method: "tools/list" }),
      });
      expect(fetchCount).toBe(2);
      expect(res.status).toBe(200);
      const payload = (await res.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(payload.result.isError).toBe(true);
      expect(payload.result.content[0].text).toContain("HTTP 429");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
