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

  it("publishes an actionable health report without leaking secrets", async () => {
    const response = await call("/healthz");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = (await response.json()) as {
      status: string;
      version: string;
      deep: boolean;
      checks: Record<string, { ok: boolean; detail: string; fingerprint?: string }>;
    };
    expect(body.status).toBe("ok");
    expect(body.deep).toBe(false);
    expect(body.checks.githubPat).toMatchObject({ ok: true });
    expect(body.checks.adminPin).toMatchObject({ ok: true });
    expect(body.checks.signingSecret.ok).toBe(true);
    expect(body.checks.signingSecret.fingerprint).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(body.checks.githubApi).toBeUndefined();

    const raw = JSON.stringify(body);
    expect(raw).not.toContain(env.SIGNING_SECRET);
    expect(raw).not.toContain(env.GITHUB_PAT);
    expect(raw).not.toContain(env.ADMIN_PIN);
  });

  it("keeps the signing-secret fingerprint stable until the secret rotates", async () => {
    const first = (await (await call("/healthz")).json()) as {
      checks: { signingSecret: { fingerprint: string } };
    };
    const second = (await (await call("/healthz")).json()) as {
      checks: { signingSecret: { fingerprint: string } };
    };
    expect(first.checks.signingSecret.fingerprint).toBe(
      second.checks.signingSecret.fingerprint,
    );

    const rotated = (await (
      await call("/healthz", {}, { SIGNING_SECRET: "rotated-secret" })
    ).json()) as { checks: { signingSecret: { fingerprint: string } } };
    expect(rotated.checks.signingSecret.fingerprint).not.toBe(
      first.checks.signingSecret.fingerprint,
    );
  });

  it("degrades the health report when a required secret is missing", async () => {
    const response = await call("/healthz", {}, { SIGNING_SECRET: "" });
    const body = (await response.json()) as {
      status: string;
      checks: { signingSecret: { ok: boolean } };
    };
    expect(body.status).toBe("error");
    expect(body.checks.signingSecret.ok).toBe(false);
  });

  it("classifies rejected Bearer tokens for clients and logs", async () => {
    const missing = await call("/mcp", { method: "POST" });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("x-mcp-error-code")).toBe("missing_token");
    expect(missing.headers.get("www-authenticate")).not.toContain(
      'error="invalid_token"',
    );
    expect(await missing.json()).toMatchObject({
      error: "unauthorized",
      error_code: "missing_token",
      reauth_required: true,
    });

    const invalid = await call("/mcp", {
      method: "POST",
      headers: { authorization: "Bearer not.a.token" },
    });
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get("x-mcp-error-code")).toBe("invalid_token");
    expect(invalid.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
    expect(await invalid.json()).toMatchObject({
      error_code: "invalid_token",
      reauth_required: true,
    });
  });

  it("serves an authenticated oneshot handshake with trace headers", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "test-verifier-with-enough-entropy";
    const code = await authorizeCode(clientId, verifier);
    const tokenResponse = await call("/token", {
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
    const { access_token: accessToken } = (await tokenResponse.json()) as {
      access_token: string;
    };

    const response = await call("/mcp/oneshot", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-mcp-trace-id")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(response.headers.get("server-timing")).toMatch(/^mcp;dur=\d+$/);
    expect(response.headers.get("mcp-session-id")).toMatch(/^oneshot-/);
    expect(await response.json()).toMatchObject({
      result: { serverInfo: { name: "GitHubProxy" } },
    });
  });

  it("remembers a browser so reconnecting within 30 days skips the PIN form", async () => {
    const { clientId } = await registerClient();
    const verifier = "device-trust-verifier-value";
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(verifier),
    );
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    const form = new URLSearchParams({
      client_id: clientId,
      redirect_uri: testRedirectUri,
      state: "reinstall-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });

    const approved = await call("/authorize", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        ...Object.fromEntries(form),
        pin: env.ADMIN_PIN,
      }),
    });
    expect(approved.status).toBe(302);
    const setCookie = approved.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("ggmp_device=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Max-Age=2592000");
    const cookie = setCookie.split(";")[0];

    const silent = await call(`/authorize?${form}`, { headers: { cookie } });
    expect(silent.status).toBe(302);
    expect(getRedirectLocation(silent).searchParams.get("state")).toBe(
      "reinstall-state",
    );
    expect(getRedirectLocation(silent).searchParams.get("code")).toBeTruthy();

    const withoutCookie = await call(`/authorize?${form}`);
    expect(withoutCookie.status).toBe(200);
    expect(await withoutCookie.text()).toContain('id="pin"');

    const forcedConsent = await call(`/authorize?${form}&prompt=consent`, {
      headers: { cookie },
    });
    expect(forcedConsent.status).toBe(200);

    const tampered = await call(`/authorize?${form}`, {
      headers: { cookie: `${cookie.slice(0, -2)}AA` },
    });
    expect(tampered.status).toBe(200);

    const afterSecretRotation = await call(
      `/authorize?${form}`,
      { headers: { cookie } },
      { SIGNING_SECRET: "rotated-signing-secret" },
    );
    expect(afterSecretRotation.status).toBe(200);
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
    expect(response.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://oauth-redirect.googleusercontent.com https://gemini.google.com",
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

  it("reads plain issues with get_issue_full_context on the oneshot profile", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "verifier-issue-context-abcdefghijklmnopqrstuv";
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
    const authHeaders = {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/repos/hrygo/demo/issues?")) {
          return new Response(
            JSON.stringify([
              {
                number: 895,
                title: "桌面端宿主静默退出后工作区永久重新连接中",
                state: "open",
                labels: [{ name: "bug" }],
                user: { login: "miniceM" },
                comments: 0,
                updated_at: "2026-12-10T09:47:13Z",
              },
              {
                number: 890,
                title: "a pull request",
                state: "open",
                pull_request: { url: "https://api.github.com/pulls/890" },
                user: { login: "bob" },
                comments: 3,
                updated_at: "2026-12-10T09:40:00Z",
              },
            ]),
            { status: 200 },
          );
        }
        if (url.endsWith("/repos/hrygo/demo/issues/895")) {
          return new Response(
            JSON.stringify({
              number: 895,
              title: "桌面端宿主静默退出后工作区永久重新连接中",
              state: "open",
              body: "复现步骤：\n1. 打开工作区\n2. 宿主退出",
              labels: [{ name: "bug" }],
              assignees: [{ login: "miniceM" }],
              comments: 1,
              user: { login: "miniceM" },
              created_at: "2026-12-10T09:47:13Z",
              updated_at: "2026-12-10T10:00:00Z",
              html_url: "https://github.com/hrygo/demo/issues/895",
            }),
            { status: 200 },
          );
        }
        if (url.includes("/repos/hrygo/demo/issues/895/comments")) {
          return new Response(
            JSON.stringify([
              {
                user: { login: "alice" },
                body: "已定位到 renderer 崩溃",
                created_at: "2026-12-10T09:55:00Z",
              },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/repos/hrygo/demo/contents/src")) {
          return new Response(
            JSON.stringify([
              { name: "index.ts", type: "file", size: 120, path: "src/index.ts" },
              { name: "lib", type: "dir", path: "src/lib" },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/repos/hrygo/demo/branches")) {
          return new Response(
            JSON.stringify([
              { name: "main", protected: true, commit: { sha: "abc1234567890" } },
              { name: "feat/x", protected: false, commit: { sha: "def5678901234" } },
            ]),
            { status: 200 },
          );
        }
        if (url.includes("/repos/hrygo/demo/pulls?")) {
          return new Response(
            JSON.stringify([
              {
                number: 77,
                title: "feat: draft flow",
                state: "open",
                draft: true,
                head: { ref: "feat/draft", sha: "abc1234567890" },
                user: { login: "flyyang" },
                updated_at: "2026-12-11T02:10:00Z",
              },
            ]),
            { status: 200 },
          );
        }
        if (url.endsWith("/repos/hrygo/demo/pulls/895")) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response("Upstream error", { status: 500 });
      }),
    );

    try {
      const listRes = await call("/mcp/oneshot", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 51, method: "tools/list" }),
      });
      const listBody = (await listRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listBody.result.tools.map((tool) => tool.name)).toContain(
        "get_issue_full_context",
      );

      const issueRes = await call("/mcp/oneshot", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 52,
          method: "tools/call",
          params: {
            name: "get_issue_full_context",
            arguments: { owner: "hrygo", repo: "demo", issue_number: 895 },
          },
        }),
      });
      const issueBody = (await issueRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(issueBody.result.isError).toBe(false);
      const text = issueBody.result.content[0].text;
      expect(text).toContain("Issue #895: 桌面端宿主静默退出后工作区永久重新连接中");
      expect(text).toContain("复现步骤");
      expect(text).toContain("@alice");
      expect(text).toContain("Labels: bug");

      const prRes = await call("/mcp/oneshot", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 53,
          method: "tools/call",
          params: {
            name: "get_pr_full_context",
            arguments: { owner: "hrygo", repo: "demo", pull_number: 895 },
          },
        }),
      });
      const prBody = (await prRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(prBody.result.isError).toBe(false);
      expect(prBody.result.content[0].text).toContain(
        "is a plain Issue, not a Pull Request",
      );
      expect(prBody.result.content[0].text).toContain("Issue #895:");

      const dirRes = await call("/mcp/oneshot", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 56,
          method: "tools/call",
          params: {
            name: "list_directory",
            arguments: { owner: "hrygo", repo: "demo", path: "src" },
          },
        }),
      });
      const dirBody = (await dirRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(dirBody.result.isError).toBe(false);
      expect(dirBody.result.content[0].text).toContain("1 dirs, 1 files");
      expect(dirBody.result.content[0].text).toContain("- lib/");
      expect(dirBody.result.content[0].text).toContain("index.ts");

      const brRes = await call("/mcp/oneshot", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 57,
          method: "tools/call",
          params: {
            name: "list_branches",
            arguments: { owner: "hrygo", repo: "demo" },
          },
        }),
      });
      const brBody = (await brRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(brBody.result.isError).toBe(false);
      expect(brBody.result.content[0].text).toContain("main [protected] @abc1234");
      expect(brBody.result.content[0].text).toContain("feat/x @def5678");

      const listPrsRes = await call("/mcp/oneshot", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 55,
          method: "tools/call",
          params: {
            name: "list_prs",
            arguments: { owner: "hrygo", repo: "demo", state: "open" },
          },
        }),
      });
      const listPrsBody = (await listPrsRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(listPrsBody.result.isError).toBe(false);
      const prsText = listPrsBody.result.content[0].text;
      expect(prsText).toContain("#77 (open draft) feat: draft flow");
      expect(prsText).toContain("head feat/draft@abc1234");
      expect(prsText).toContain("1 shown");

      const listRes2 = await call("/mcp/oneshot", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 54,
          method: "tools/call",
          params: {
            name: "list_issues",
            arguments: { owner: "hrygo", repo: "demo", limit: 10 },
          },
        }),
      });
      const listBody2 = (await listRes2.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(listBody2.result.isError).toBe(false);
      const listText = listBody2.result.content[0].text;
      expect(listText).toContain("#895 (open) [bug]");
      expect(listText).toContain("1 shown");
      expect(listText).not.toContain("#890");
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
        if (url.includes("/pulls/9/reviews")) {
          return new Response(
            JSON.stringify([
              {
                user: { login: "hrygo" },
                state: "COMMENTED",
                body: "### PR Review 意见（#784）\n\n- **[P2] 文档编号冲突**",
              },
              { user: { login: "hrygo" }, state: "DISMISSED", body: "" },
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
      expect(prBody.result.content[0].text).toContain("## Reviews (1)");
      expect(prBody.result.content[0].text).toContain("[COMMENTED]");
      expect(prBody.result.content[0].text).toContain("[P2] 文档编号冲突");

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
      const listErrPayload = (await res.json()) as {
        error: { code: number; message: string };
      };
      expect(listErrPayload.error.code).toBe(-32000);
      expect(listErrPayload.error.message).toContain("HTTP 429");

      // Non-idempotent write tools/call must NOT retry on 429 and returns CallToolResult isError: true
      fetchCount = 0;
      const writeRes = await call("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 81,
          method: "tools/call",
          params: { name: "push_files", arguments: {} },
        }),
      });
      expect(fetchCount).toBe(1);
      const writePayload = (await writeRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(writePayload.result.isError).toBe(true);
      expect(writePayload.result.content[0].text).toContain("HTTP 429");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("serves compact /mcp/oneshot tools/list locally and runs manage_issue_or_pr + dispatch_workflow", async () => {
    expect(parseMcpProfile("/mcp/oneshot")).toEqual({
      resourcePath: "/mcp/oneshot",
      overrideTools: true,
      oneshot: true,
    });
    expect(parseMcpProfile("/mcp/oneshot/readonly")).toEqual({
      resourcePath: "/mcp/oneshot/readonly",
      overrideTools: true,
      oneshot: true,
      readonly: true,
    });

    const { clientId, clientSecret } = await registerClient();
    const verifier = "verifier-oneshot-profile-abcdefghijklmnopqrstuvwxyz";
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

    const initRes = await call("/mcp/oneshot", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 88,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      }),
    });
    expect(initRes.status).toBe(200);
    const oneshotSessionId = initRes.headers.get("mcp-session-id");
    expect(oneshotSessionId).toMatch(/^oneshot-/);

    const notifRes = await call("/mcp/oneshot", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        "mcp-session-id": oneshotSessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notifRes.status).toBe(202);

    const pingRes = await call("/mcp/oneshot", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        "mcp-session-id": oneshotSessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 89, method: "ping" }),
    });
    expect(pingRes.status).toBe(200);
    expect(pingRes.headers.get("mcp-session-id")).toBe(oneshotSessionId);

    const oneshotListRes = await call("/mcp/oneshot", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        "mcp-session-id": oneshotSessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 90, method: "tools/list" }),
    });
    expect(oneshotListRes.status).toBe(200);
    expect(oneshotListRes.headers.get("mcp-session-id")).toBe(oneshotSessionId);
    const oneshotList = (await oneshotListRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(oneshotList.result.tools.map((t) => t.name)).toEqual([
      "batch_get_file_contents",
      "get_failed_ci_summary",
      "get_issue_full_context",
      "get_pr_full_context",
      "list_branches",
      "list_directory",
      "list_issues",
      "list_prs",
      "repo_overview",
      "commit_and_open_pr",
      "manage_issue_or_pr",
      "dispatch_workflow",
    ]);

    const oneshotRoRes = await call("/mcp/oneshot/readonly", {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 91, method: "tools/list" }),
    });
    const oneshotRo = (await oneshotRoRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(oneshotRo.result.tools.map((t) => t.name)).toEqual([
      "batch_get_file_contents",
      "get_failed_ci_summary",
      "get_issue_full_context",
      "get_pr_full_context",
      "list_branches",
      "list_directory",
      "list_issues",
      "list_prs",
      "repo_overview",
    ]);

    let patchedPrBody = false;
    let dispatchedRef = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/issues") && init?.method === "POST") {
          return new Response(
            JSON.stringify({ number: 77, html_url: "https://github.com/hrygo/demo/issues/77" }),
            { status: 201 },
          );
        }
        if (url.endsWith("/issues/77") && init?.method === "PATCH") {
          patchedPrBody = true;
          return new Response(JSON.stringify({ html_url: "https://github.com/hrygo/demo/pull/77" }), { status: 200 });
        }
        if (url.endsWith("/issues/77/labels") && init?.method === "POST") {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (url.endsWith("/issues/77/comments") && init?.method === "POST") {
          return new Response(JSON.stringify({ id: 1 }), { status: 201 });
        }
        if (url.endsWith("/pulls/77/reviews") && init?.method === "POST") {
          return new Response(JSON.stringify({ id: 2 }), { status: 200 });
        }
        if (url.endsWith("/pulls/77/merge") && init?.method === "PUT") {
          return new Response(JSON.stringify({ merged: true }), { status: 200 });
        }
        if (url.endsWith("/repos/hrygo/demo")) {
          return new Response(JSON.stringify({ default_branch: "master" }), { status: 200 });
        }
        if (url.includes("/actions/workflows/ci.yml/dispatches") && init?.method === "POST") {
          const parsed = typeof init.body === "string" ? JSON.parse(init.body) : {};
          dispatchedRef = parsed.ref ?? "";
          return new Response(null, { status: 204 });
        }
        if (url.includes("/actions/runs/555/rerun-failed-jobs") && init?.method === "POST") {
          return new Response(null, { status: 201 });
        }
        return new Response(`Unexpected ${url}`, { status: 500 });
      }),
    );

    try {
      const manageRes = await call("/mcp/oneshot", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 92,
          method: "tools/call",
          params: {
            name: "manage_issue_or_pr",
            arguments: {
              owner: "hrygo",
              repo: "demo",
              title: "Auto task",
              labels: ["automation"],
              comment: "Kicking off",
            },
          },
        }),
      });
      const manageBody = (await manageRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(manageBody.result.isError).toBe(false);
      expect(manageBody.result.content[0].text).toContain("Created Issue #77");
      expect(manageBody.result.content[0].text).toContain("Posted comment on #77");

      // Review + additive label + merge must NOT PATCH the PR body
      const reviewMergeRes = await call("/mcp/oneshot", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 920,
          method: "tools/call",
          params: {
            name: "manage_issue_or_pr",
            arguments: {
              owner: "hrygo",
              repo: "demo",
              number: 77,
              labels: ["approved"],
              review_event: "APPROVE",
              review_body: "Ship it",
              merge_method: "squash",
            },
          },
        }),
      });
      const reviewMergeBody = (await reviewMergeRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(reviewMergeBody.result.isError).toBe(false);
      expect(patchedPrBody).toBe(false);
      expect(reviewMergeBody.result.content[0].text).toContain("Added labels [approved]");
      expect(reviewMergeBody.result.content[0].text).toContain("Submitted PR review (APPROVE)");
      expect(reviewMergeBody.result.content[0].text).toContain("Merged PR #77 via squash");

      // Dispatch without ref resolves repo default_branch ("master")
      const dispatchRes = await call("/mcp/oneshot", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 93,
          method: "tools/call",
          params: {
            name: "dispatch_workflow",
            arguments: { owner: "hrygo", repo: "demo", workflow_id: "ci.yml" },
          },
        }),
      });
      const dispatchBody = (await dispatchRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(dispatchBody.result.isError).toBe(false);
      expect(dispatchedRef).toBe("master");
      expect(dispatchBody.result.content[0].text).toContain('Dispatched workflow "ci.yml" on ref "master"');

      // Rerun failed jobs
      const rerunRes = await call("/mcp/oneshot", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 94,
          method: "tools/call",
          params: {
            name: "dispatch_workflow",
            arguments: { owner: "hrygo", repo: "demo", rerun_run_id: 555 },
          },
        }),
      });
      const rerunBody = (await rerunRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(rerunBody.result.isError).toBe(false);
      expect(rerunBody.result.content[0].text).toContain("run #555");

      // Readonly blocks manage_issue_or_pr and dispatch_workflow
      const roManage = await call("/mcp/oneshot/readonly", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 95,
          method: "tools/call",
          params: { name: "manage_issue_or_pr", arguments: { owner: "hrygo", repo: "demo", title: "x" } },
        }),
      });
      expect(((await roManage.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

      const roDispatch = await call("/mcp/oneshot/readonly", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 96,
          method: "tools/call",
          params: { name: "dispatch_workflow", arguments: { owner: "hrygo", repo: "demo", workflow_id: "ci.yml" } },
        }),
      });
      expect(((await roDispatch.json()) as { result: { isError: boolean } }).result.isError).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("enforces full local isolation on /mcp/oneshot and guards edge cases across tools", async () => {
    const { clientId, clientSecret } = await registerClient();
    const verifier = "verifier-egm-hardening-abcdefghijklmnopqrstuvwxyz";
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

    let upstreamFetchCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        upstreamFetchCount += 1;
        if (url.includes("/actions/runs?")) {
          return new Response(
            JSON.stringify({ workflow_runs: [{ id: 301, name: "CI", run_number: 1 }] }),
            { status: 200 },
          );
        }
        if (url.includes("/actions/runs/301/jobs")) {
          return new Response(
            JSON.stringify({ jobs: [{ id: 302, name: "test", conclusion: "failure", steps: [] }] }),
            { status: 200 },
          );
        }
        if (url.includes("/actions/jobs/302/logs")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/steal-log" },
          });
        }
        if (url.endsWith("/issues") && init?.method === "POST") {
          return new Response(
            JSON.stringify({ number: 88, html_url: "https://github.com/hrygo/demo/issues/88" }),
            { status: 201 },
          );
        }
        if (url.endsWith("/issues/88/comments") && init?.method === "POST") {
          return new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 });
        }
        if (url.endsWith("/repos/hrygo/demo")) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        if (url.endsWith("/git/ref/heads/feat/exec")) {
          return new Response("Not Found", { status: 404 });
        }
        if (url.endsWith("/git/ref/heads/dev")) {
          return new Response(JSON.stringify({ object: { sha: "c-dev" } }), { status: 200 });
        }
        if (url.endsWith("/git/commits/c-dev")) {
          return new Response(JSON.stringify({ tree: { sha: "t-dev" } }), { status: 200 });
        }
        if (url.endsWith("/git/trees") && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { tree: Array<{ mode: string }> };
          expect(parsed.tree[0]?.mode).toBe("100755");
          return new Response(JSON.stringify({ sha: "t-new" }), { status: 201 });
        }
        if (url.endsWith("/git/commits") && init?.method === "POST") {
          return new Response(JSON.stringify({ sha: "c-new" }), { status: 201 });
        }
        if (url.endsWith("/git/refs") && init?.method === "POST") {
          return new Response(JSON.stringify({ ref: "refs/heads/feat/exec" }), { status: 201 });
        }
        if (url.includes("/pulls?state=open")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (url.endsWith("/pulls") && init?.method === "POST") {
          return new Response(
            JSON.stringify({ number: 99, draft: true, html_url: "https://github.com/hrygo/demo/pull/99" }),
            { status: 201 },
          );
        }
        return new Response("Server Error", { status: 502 });
      }),
    );

    try {
      // 1. /mcp/oneshot GET -> 405, DELETE -> 204, non-virtual tools/call -> -32601, unknown RPC -> -32601 (0 upstream fetches!)
      const getOneshot = await call("/mcp/oneshot", {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}`, "mcp-session-id": "oneshot-abc" },
      });
      expect(getOneshot.status).toBe(405);

      const delOneshot = await call("/mcp/oneshot", {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}`, "mcp-session-id": "oneshot-abc" },
      });
      expect(delOneshot.status).toBe(204);

      const nonVirtual = await call("/mcp/oneshot", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          "mcp-session-id": "oneshot-abc",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 100,
          method: "tools/call",
          params: { name: "delete_repository", arguments: {} },
        }),
      });
      const nonVirtualJson = (await nonVirtual.json()) as { error: { code: number } };
      expect(nonVirtualJson.error.code).toBe(-32601);
      expect(nonVirtual.headers.get("mcp-session-id")).toBe("oneshot-abc");

      const unknownRpc = await call("/mcp/oneshot", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 101, method: "resources/list" }),
      });
      expect(((await unknownRpc.json()) as { error: { code: number } }).error.code).toBe(-32601);
      expect(upstreamFetchCount).toBe(0);

      // /mcp/oneshot/strict must NOT inject SERVER_AUTO_INSTRUCTIONS
      const strictInit = await call("/mcp/oneshot/strict", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 102, method: "initialize" }),
      });
      const strictInitJson = (await strictInit.json()) as { result: { instructions?: string } };
      expect(strictInitJson.result.instructions).toBeUndefined();

      // 2. manage_issue_or_pr invalid enum & partial failure preservation
      const badEnum = await call("/mcp/oneshot", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 103,
          method: "tools/call",
          params: { name: "manage_issue_or_pr", arguments: { owner: "hrygo", repo: "demo", number: 88, review_event: "approve" } },
        }),
      });
      expect(((await badEnum.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

      const partialFail = await call("/mcp/oneshot", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 104,
          method: "tools/call",
          params: { name: "manage_issue_or_pr", arguments: { owner: "hrygo", repo: "demo", title: "New", comment: "fail" } },
        }),
      });
      const partialBody = (await partialFail.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(partialBody.result.isError).toBe(true);
      expect(partialBody.result.content[0].text).toContain("Completed before failure:");
      expect(partialBody.result.content[0].text).toContain("Created Issue #88");

      // 3. commit_and_open_pr protected branch bypass & path traversal & executable bit
      const protBranch = await call("/mcp/oneshot", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 105,
          method: "tools/call",
          params: {
            name: "commit_and_open_pr",
            arguments: { owner: "hrygo", repo: "demo", branch: "main", base: "dev", commit_message: "x", title: "x", files: [{ path: "a.sh", content: "hi" }] },
          },
        }),
      });
      expect(((await protBranch.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

      const travPath = await call("/mcp/oneshot", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 106,
          method: "tools/call",
          params: {
            name: "commit_and_open_pr",
            arguments: { owner: "hrygo", repo: "demo", branch: "feat/x", base: "dev", commit_message: "x", title: "x", files: [{ path: "../etc/passwd", content: "x" }] },
          },
        }),
      });
      expect(((await travPath.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

      const execCommit = await call("/mcp/oneshot", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 107,
          method: "tools/call",
          params: {
            name: "commit_and_open_pr",
            arguments: { owner: "hrygo", repo: "demo", branch: "feat/exec", base: "dev", commit_message: "add script", title: "add script", files: [{ path: "run.sh", content: "#!/bin/sh", executable: true }] },
          },
        }),
      });
      expect(((await execCommit.json()) as { result: { isError: boolean } }).result.isError).toBe(false);

      // 4. get_failed_ci_summary blocks untrusted redirect hosts
      const badRedirect = await call("/mcp/oneshot", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 108,
          method: "tools/call",
          params: { name: "get_failed_ci_summary", arguments: { owner: "hrygo", repo: "demo" } },
        }),
      });
      expect(((await badRedirect.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text).toContain("Blocked untrusted job log redirect URL");

      // 5. dispatch_workflow repo lookup 404 propagates error
      const dispatch404 = await call("/mcp/oneshot", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 109,
          method: "tools/call",
          params: { name: "dispatch_workflow", arguments: { owner: "hrygo", repo: "demo", workflow_id: 123 } },
        }),
      });
      const dispatch404Json = (await dispatch404.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(dispatch404Json.result.isError).toBe(true);
      expect(dispatch404Json.result.content[0].text).toContain("HTTP 404");

      // 6. Upstream DELETE 404 must NOT trigger initialize, and write tools/call 502 must NOT retry
      const prevCount = upstreamFetchCount;
      const delRes = await call("/mcp", {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}`, "mcp-session-id": "stale-s" },
      });
      expect(delRes.status).toBe(502);
      expect(upstreamFetchCount - prevCount).toBe(1);

      const prevCount2 = upstreamFetchCount;
      const write502 = await call("/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 110,
          method: "tools/call",
          params: { name: "create_issue", arguments: {} },
        }),
      });
      expect(write502.status).toBe(502);
      expect(upstreamFetchCount - prevCount2).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
