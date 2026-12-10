import { CORS_HEADERS, Env, json } from "./types";

type TokenPayload = {
  typ: "auth_code" | "access" | "refresh";
  sub?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope?: string;
  iat: number;
  exp: number;
  jti: string;
};

const DEFAULT_SCOPE = "repo read:org gist project issues pull_requests";
const DEFAULT_REDIRECT_PREFIX =
  "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-";
const AUTH_CODE_TTL_SECONDS = 600;
const TOKEN_TTL_SECONDS = 315_360_000;
const AUTHORIZE_RATE_LIMIT_PERIOD_SECONDS = 60;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function authorizationHeaders(env: Env): Record<string, string> {
  const prefix = env.ALLOWED_REDIRECT_PREFIX || DEFAULT_REDIRECT_PREFIX;
  let redirectOrigin = "";
  try {
    const parsed = new URL(prefix);
    if (parsed.protocol === "https:") {
      redirectOrigin = ` ${parsed.origin}`;
    }
  } catch {
    // Ignore malformed custom redirect prefixes; isAllowedRedirect rejects them anyway.
  }
  return {
    "cache-control": "no-store",
    pragma: "no-cache",
    "content-security-policy":
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${redirectOrigin} https://gemini.google.com; base-uri 'none'; frame-ancestors 'none'`,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  };
}

function base64url(bytes: Uint8Array | string): string {
  const data = typeof bytes === "string" ? encoder.encode(bytes) : bytes;
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64urlDecode(value: string): Uint8Array {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(
    Math.ceil(value.length / 4) * 4,
    "=",
  );
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

async function hmacKey(secret: string): Promise<CryptoKey> {
  const cached = hmacKeyCache.get(secret);
  if (cached) return cached;
  const keyPromise = crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  if (hmacKeyCache.size >= 4) {
    hmacKeyCache.clear();
  }
  hmacKeyCache.set(secret, keyPromise);
  return keyPromise;
}

async function createSignedToken(
  env: Env,
  claims: Omit<TokenPayload, "iat" | "exp" | "jti">,
  ttlSeconds: number,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: TokenPayload = {
    ...claims,
    iat: now,
    exp: now + ttlSeconds,
    jti: crypto.randomUUID(),
  };
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(JSON.stringify(payload));
  const unsigned = `${header}.${body}`;
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    encoder.encode(unsigned),
  );
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

export async function verifySignedToken(
  env: Env,
  token: string,
  expectedType?: TokenPayload["typ"],
): Promise<TokenPayload> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Malformed token");
  const [header, body, signature] = parts;
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    Uint8Array.from(base64urlDecode(signature)).buffer,
    encoder.encode(`${header}.${body}`),
  );
  if (!valid) throw new Error("Invalid token signature");

  const parsedHeader = JSON.parse(decoder.decode(base64urlDecode(header))) as {
    alg?: string;
  };
  if (parsedHeader.alg !== "HS256") throw new Error("Unsupported token algorithm");

  const payload = JSON.parse(
    decoder.decode(base64urlDecode(body)),
  ) as TokenPayload;
  if (!payload.typ || !payload.exp || payload.exp <= Date.now() / 1000) {
    throw new Error("Expired token");
  }
  if (expectedType && payload.typ !== expectedType) {
    throw new Error("Unexpected token type");
  }
  return payload;
}

async function sha256(value: string): Promise<string> {
  return base64url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", encoder.encode(value)),
    ),
  );
}

async function safelyEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(a), sha256(b)]);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

async function clientSecretFor(env: Env, clientId: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    encoder.encode(`client-secret:${clientId}`),
  );
  return base64url(new Uint8Array(signature));
}

async function verifyClientSecret(
  env: Env,
  clientId: string,
  secret: string,
): Promise<boolean> {
  return safelyEqual(secret, await clientSecretFor(env, clientId));
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
      })[char] ?? char,
  );
}

function isAllowedRedirect(env: Env, redirectUri: string): boolean {
  try {
    const url = new URL(redirectUri);
    const prefix = env.ALLOWED_REDIRECT_PREFIX || DEFAULT_REDIRECT_PREFIX;
    if (url.protocol !== "https:" || prefix === "") return false;
    const allowed = new URL(prefix);
    return (
      url.origin === allowed.origin &&
      url.pathname.startsWith(allowed.pathname)
    );
  } catch {
    return false;
  }
}

function hasValidPkce(params: URLSearchParams): boolean {
  const challenge = params.get("code_challenge") ?? "";
  const method = params.get("code_challenge_method") ?? "";
  return method === "S256" && /^[A-Za-z0-9_-]{43,128}$/.test(challenge);
}

async function enforceAuthorizeRateLimit(
  request: Request,
  env: Env,
): Promise<Response | null> {
  if (!env.AUTHORIZE_RATE_LIMITER) return null;

  const clientIp =
    request.headers.get("cf-connecting-ip")?.trim() || "unknown";
  try {
    const outcome = await env.AUTHORIZE_RATE_LIMITER.limit({
      key: `${clientIp}:authorize`,
    });
    if (outcome.success) return null;
  } catch (error) {
    console.error("Authorize rate limiter failed", error);
    return new Response("Authorization temporarily unavailable", {
      status: 503,
      headers: {
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
      },
    });
  }

  return new Response("Too many authorization attempts. Try again later.", {
    status: 429,
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      "retry-after": String(AUTHORIZE_RATE_LIMIT_PERIOD_SECONDS),
      "x-content-type-options": "nosniff",
    },
  });
}

function prefersEnglish(request: Request): boolean {
  const acceptLanguage = request.headers.get("accept-language")?.toLowerCase();
  if (!acceptLanguage) return false;
  return !acceptLanguage.includes("zh");
}

function authorizationPage(
  params: URLSearchParams,
  error = "",
  english = false,
): string {
  const values = {
    client_id: params.get("client_id") ?? "",
    redirect_uri: params.get("redirect_uri") ?? "",
    state: params.get("state") ?? "",
    code_challenge: params.get("code_challenge") ?? "",
    code_challenge_method: params.get("code_challenge_method") ?? "S256",
    scope: params.get("scope") || DEFAULT_SCOPE,
  };
  const copy = english
    ? {
        lang: "en",
        title: "Authorize Gemini GitHub MCP",
        description:
          "Enter the 12-digit authorization PIN generated during deployment. Once authorized, Gemini can invoke your GitHub Remote MCP tools.",
        hint: 'This page is valid for about 10 minutes. If you see "Session token is expired", restart the connector flow in Gemini.',
        label: "Authorization PIN",
        placeholder: "12-digit PIN",
        submit: "Authorize and continue",
      }
    : {
        lang: "zh-CN",
        title: "授权 Gemini GitHub MCP",
        description:
          "输入部署时生成的 12 位授权 PIN。授权后，Gemini 可调用 GitHub Remote MCP 的代码、Issue 与 PR 工具。",
        hint: "此页面约 10 分钟内有效。若提示 Session token is expired，请回到 Gemini 重新添加 Connector。",
        label: "授权 PIN",
        placeholder: "输入 12 位数字 PIN",
        submit: "授权并继续",
      };
  const errorBlock = error
    ? `<div class="error">${escapeHtml(error)}</div>`
    : "";
  return `<!doctype html>
<html lang="${copy.lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${copy.title}</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0d1117; color: #e6edf3; }
    main { width: min(420px, 100%); padding: 30px; border: 1px solid #30363d;
      border-radius: 16px; background: #161b22; box-shadow: 0 18px 50px #0008; }
    h1 { margin: 0 0 10px; font-size: 1.3rem; }
    p { margin: 0 0 20px; color: #9da7b3; line-height: 1.5; }
    .hint { margin-top: -8px; font-size: .85rem; color: #8b949e; }
    label { display: block; margin-bottom: 7px; font-size: .9rem; font-weight: 650; }
    input { width: 100%; padding: 13px; margin-bottom: 18px; border: 1px solid #3d444d;
      border-radius: 9px; background: #0d1117; color: inherit; font-size: 1rem; }
    button { width: 100%; padding: 13px; border: 0; border-radius: 9px;
      background: #238636; color: white; font-size: 1rem; font-weight: 700; cursor: pointer; }
    button:hover { background: #2ea043; }
    .error { margin-bottom: 16px; padding: 11px 12px; border: 1px solid #f85149;
      border-radius: 8px; background: #f851491a; color: #ff7b72; line-height: 1.45; }
  </style>
</head>
<body>
  <main>
    <h1>${copy.title}</h1>
    <p>${copy.description}</p>
    <p class="hint">${escapeHtml(copy.hint)}</p>
    ${errorBlock}
    <form method="post" action="/authorize">
      ${Object.entries(values)
        .map(
          ([name, value]) =>
            `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`,
        )
        .join("\n      ")}
      <label for="pin">${copy.label}</label>
      <input id="pin" name="pin" type="password" inputmode="numeric"
        autocomplete="one-time-code" placeholder="${copy.placeholder}" required autofocus>
      <button type="submit">${copy.submit}</button>
    </form>
  </main>
</body>
</html>`;
}

export function metadataResponse(request: Request): Response {
  const baseUrl = new URL(request.url).origin;
  return json({
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/authorize`,
    token_endpoint: `${baseUrl}/token`,
    registration_endpoint: `${baseUrl}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
  });
}

export function protectedResourceResponse(
  request: Request,
  resourcePath = "/mcp",
): Response {
  const baseUrl = new URL(request.url).origin;
  return json({
    resource: `${baseUrl}${resourcePath}`,
    authorization_servers: [baseUrl],
    bearer_methods_supported: ["header"],
  });
}

async function parseBody(request: Request): Promise<Record<string, string>> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    const data = await request.json<Record<string, unknown>>().catch(() => ({}));
    return Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, String(value ?? "")]),
    );
  }
  const form = await request.formData().catch(() => new FormData());
  const result: Record<string, string> = {};
  form.forEach((value, key) => {
    result[key] = String(value);
  });
  return result;
}

function safelyDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseBasicClientCredentials(request: Request): {
  client_id?: string;
  client_secret?: string;
} {
  const header = request.headers.get("authorization") ?? "";
  if (!/^basic\s+/i.test(header)) return {};
  try {
    const decoded = atob(header.replace(/^basic\s+/i, "").trim());
    const separator = decoded.indexOf(":");
    if (separator < 0) return {};
    return {
      client_id: safelyDecodeURIComponent(decoded.slice(0, separator)),
      client_secret: safelyDecodeURIComponent(decoded.slice(separator + 1)),
    };
  } catch {
    return {};
  }
}

export async function registerClient(request: Request, env: Env): Promise<Response> {
  const body = await request
    .json<Record<string, unknown>>()
    .catch(() => ({} as Record<string, unknown>));
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  const validRedirectUris = redirectUris.every(
    (value) => typeof value === "string" && isAllowedRedirect(env, value),
  );
  if (redirectUris.length === 0 || !validRedirectUris) {
    return json(
      {
        error: "invalid_client_metadata",
        error_description: "redirect_uris must contain allowed Gemini callbacks",
      },
      { status: 400 },
    );
  }
  // v2 clients opt into secret validation. Legacy mcp-client-* IDs keep the
  // public-client behavior so existing Gemini connectors survive an upgrade.
  const clientId = `mcp-client-v2-${crypto.randomUUID()}`;
  const clientSecret = await clientSecretFor(env, clientId);
  return json(
    {
      client_id: clientId,
      client_secret: clientSecret,
      client_secret_expires_at: 0,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_post",
      ...(typeof body.client_name === "string"
        ? { client_name: body.client_name }
        : {}),
    },
    { status: 201 },
  );
}

export async function authorizeRequest(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const english = prefersEnglish(request);
  if (request.method === "GET") {
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!isAllowedRedirect(env, redirectUri)) {
      return new Response("Unsupported redirect_uri", { status: 400 });
    }
    if (!hasValidPkce(params)) {
      return new Response("PKCE S256 code_challenge is required", {
        status: 400,
      });
    }
    return new Response(authorizationPage(params, "", english), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        ...authorizationHeaders(env),
      },
    });
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { allow: "GET, POST" },
    });
  }

  const rateLimited = await enforceAuthorizeRateLimit(request, env);
  if (rateLimited) return rateLimited;

  const formData = await request.formData();
  for (const [key, value] of formData.entries()) {
    params.set(key, String(value));
  }
  const pin = (params.get("pin") ?? "").replace(/\s+/g, "");
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!isAllowedRedirect(env, redirectUri)) {
    return new Response("Unsupported redirect_uri", { status: 400 });
  }
  if (!hasValidPkce(params)) {
    return new Response("PKCE S256 code_challenge is required", {
      status: 400,
    });
  }
  if (!(await safelyEqual(pin, env.ADMIN_PIN))) {
    const wrongPinMessage = english
      ? "Invalid authorization PIN. If you lost it, run gemini-github-mcp setup --pin-only in your terminal to generate a new one without interrupting existing connections."
      : "授权 PIN 不正确。如已遗失，请在终端运行 gemini-github-mcp setup --pin-only 生成新 PIN（不会中断现有连接）。";
    return new Response(authorizationPage(params, wrongPinMessage, english), {
      status: 401,
      headers: {
        "content-type": "text/html; charset=utf-8",
        ...authorizationHeaders(env),
      },
    });
  }

  params.delete("pin");
  const code = await createSignedToken(
    env,
    {
      typ: "auth_code",
      client_id: params.get("client_id") ?? "gemini",
      redirect_uri: redirectUri,
      code_challenge: params.get("code_challenge")!,
      code_challenge_method: "S256",
      scope: params.get("scope") || DEFAULT_SCOPE,
    },
    AUTH_CODE_TTL_SECONDS,
  );
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  const state = params.get("state");
  if (state) target.searchParams.set("state", state);
  return Response.redirect(target.toString(), 302);
}

export function logAuthRejected(entry: {
  path: string;
  status: number;
  reason: string;
  grantType?: string;
  hasAuthHeader?: boolean;
  clientId?: string;
}): void {
  const clientIdPrefix = entry.clientId
    ? entry.clientId.slice(0, 14)
    : undefined;
  console.log(
    JSON.stringify({
      event: "auth_rejected",
      path: entry.path,
      status: entry.status,
      reason: entry.reason,
      ...(entry.grantType ? { grantType: entry.grantType } : {}),
      ...(entry.hasAuthHeader !== undefined
        ? { hasAuthHeader: entry.hasAuthHeader }
        : {}),
      ...(clientIdPrefix ? { clientIdPrefix } : {}),
    }),
  );
}

async function verifyV2ClientCredentials(
  env: Env,
  clientId: string,
  clientSecret: string | undefined,
  grantType: string,
  noStore: Record<string, string>,
): Promise<Response | null> {
  if (
    clientId.startsWith("mcp-client-v2-") &&
    (!clientSecret || !(await verifyClientSecret(env, clientId, clientSecret)))
  ) {
    logAuthRejected({
      path: "/token",
      status: 401,
      reason: clientSecret ? "invalid_client_secret" : "missing_client_secret",
      grantType,
      clientId,
    });
    return json(
      {
        error: "invalid_client",
        error_description: "Invalid or missing client secret",
      },
      { status: 401, headers: noStore },
    );
  }
  return null;
}

export async function tokenRequest(request: Request, env: Env): Promise<Response> {
  const body = await parseBody(request);
  const noStore = {
    "cache-control": "no-store",
    pragma: "no-cache",
  };
  const basic = parseBasicClientCredentials(request);
  if (basic.client_id && body.client_id && basic.client_id !== body.client_id) {
    logAuthRejected({
      path: "/token",
      status: 401,
      reason: "conflicting_client_credentials",
      grantType: body.grant_type,
      clientId: body.client_id,
    });
    return json(
      {
        error: "invalid_client",
        error_description: "Conflicting client credentials",
      },
      { status: 401, headers: noStore },
    );
  }
  if (!body.client_id && basic.client_id) body.client_id = basic.client_id;
  if (!body.client_secret && basic.client_secret) {
    body.client_secret = basic.client_secret;
  }
  let clientId = body.client_id || "gemini";
  let scope = body.scope || DEFAULT_SCOPE;

  if (body.grant_type === "authorization_code") {
    if (!body.code) {
      logAuthRejected({
        path: "/token",
        status: 400,
        reason: "missing_code",
        grantType: body.grant_type,
        clientId,
      });
      return json(
        { error: "invalid_request", error_description: "Missing code" },
        { status: 400, headers: noStore },
      );
    }
    try {
      const claims = await verifySignedToken(env, body.code, "auth_code");
      if (
        body.client_id &&
        claims.client_id &&
        body.client_id !== claims.client_id
      ) {
        throw new Error("Authorization code was issued to another client");
      }
      clientId = claims.client_id || clientId;
      scope = claims.scope || scope;
      const clientErr = await verifyV2ClientCredentials(
        env,
        clientId,
        body.client_secret,
        body.grant_type,
        noStore,
      );
      if (clientErr) return clientErr;

      const verifier = body.code_verifier || "";
      if (
        !claims.code_challenge ||
        claims.code_challenge_method !== "S256" ||
        !verifier ||
        !(await safelyEqual(await sha256(verifier), claims.code_challenge))
      ) {
        logAuthRejected({
          path: "/token",
          status: 400,
          reason: "pkce_verification_failed",
          grantType: body.grant_type,
          clientId,
        });
        return json(
          {
            error: "invalid_grant",
            error_description: "PKCE verification failed",
          },
          { status: 400, headers: noStore },
        );
      }
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : "Invalid authorization code";
      logAuthRejected({
        path: "/token",
        status: 400,
        reason: detail,
        grantType: body.grant_type,
        clientId,
      });
      return json(
        {
          error: "invalid_grant",
          error_description: detail,
        },
        { status: 400, headers: noStore },
      );
    }
  } else if (body.grant_type === "refresh_token") {
    if (!body.refresh_token) {
      logAuthRejected({
        path: "/token",
        status: 400,
        reason: "missing_refresh_token",
        grantType: body.grant_type,
        clientId,
      });
      return json(
        {
          error: "invalid_request",
          error_description: "Missing refresh_token",
        },
        { status: 400, headers: noStore },
      );
    }
    try {
      const claims = await verifySignedToken(env, body.refresh_token, "refresh");
      if (
        body.client_id &&
        claims.client_id &&
        body.client_id !== claims.client_id
      ) {
        throw new Error("Refresh token was issued to another client");
      }
      clientId = claims.client_id || clientId;
      scope = claims.scope || scope;
      const clientErr = await verifyV2ClientCredentials(
        env,
        clientId,
        body.client_secret,
        body.grant_type,
        noStore,
      );
      if (clientErr) return clientErr;
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : "Invalid refresh token";
      logAuthRejected({
        path: "/token",
        status: 400,
        reason: detail,
        grantType: body.grant_type,
        clientId,
      });
      return json(
        {
          error: "invalid_grant",
          error_description: detail,
        },
        { status: 400, headers: noStore },
      );
    }
  } else {
    logAuthRejected({
      path: "/token",
      status: 400,
      reason: "unsupported_grant_type",
      grantType: body.grant_type,
      clientId,
    });
    return json(
      {
        error: "unsupported_grant_type",
        error_description: "Unsupported grant_type",
      },
      { status: 400, headers: noStore },
    );
  }

  const accessToken = await createSignedToken(
    env,
    { typ: "access", sub: clientId, client_id: clientId, scope },
    TOKEN_TTL_SECONDS,
  );
  const refreshToken = await createSignedToken(
    env,
    { typ: "refresh", sub: clientId, client_id: clientId, scope },
    TOKEN_TTL_SECONDS,
  );
  return json(
    {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope,
    },
    { headers: noStore },
  );
}

export function unauthorizedMcp(
  request: Request,
  detail: string,
  resourcePath = "/mcp",
): Response {
  logAuthRejected({
    path: resourcePath,
    status: 401,
    reason: detail,
    hasAuthHeader: request.headers.has("authorization"),
  });
  const baseUrl = new URL(request.url).origin;
  const metadataSuffix = resourcePath === "/mcp" ? "" : resourcePath;
  return json(
    { error: "unauthorized", error_description: detail },
    {
      status: 401,
      headers: {
        ...CORS_HEADERS,
        "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource${metadataSuffix}"`,
      },
    },
  );
}
