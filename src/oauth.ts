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
// A browser that already completed the PIN flow is remembered for a month, so
// re-adding or re-registering the connector (the usual Gemini reinstall) does
// not interrupt the user with the PIN form again. Rotating SIGNING_SECRET
// invalidates every trust cookie, exactly like it invalidates access tokens.
const DEVICE_COOKIE_NAME = "ggmp_device";
const DEVICE_TRUST_SECONDS = 30 * 24 * 60 * 60;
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

function readCookie(header: string | null, name: string): string {
  if (!header) return "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    return part.slice(index + 1).trim();
  }
  return "";
}

async function deviceTrustCookie(env: Env, expiresAt: number): Promise<string> {
  const payload = base64url(JSON.stringify({ v: 1, exp: expiresAt }));
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    encoder.encode(`device-trust:${payload}`),
  );
  return `${payload}.${base64url(new Uint8Array(signature))}`;
}

/**
 * True when this browser already passed the PIN check within the trust window.
 * Only the PIN form is skipped: redirect allow-listing, PKCE verification and
 * the signed authorization code all still run, and the cookie itself is an
 * HMAC bound to SIGNING_SECRET.
 */
async function hasTrustedDevice(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_PIN) return false;
  const raw = readCookie(request.headers.get("cookie"), DEVICE_COOKIE_NAME);
  const [payload, signature] = raw.split(".");
  if (!payload || !signature) return false;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(env.SIGNING_SECRET),
      Uint8Array.from(base64urlDecode(signature)).buffer,
      encoder.encode(`device-trust:${payload}`),
    );
    if (!valid) return false;
    const parsed = JSON.parse(decoder.decode(base64urlDecode(payload))) as {
      v?: number;
      exp?: number;
    };
    return (
      parsed.v === 1 &&
      typeof parsed.exp === "number" &&
      parsed.exp > Date.now() / 1000
    );
  } catch {
    return false;
  }
}

/**
 * Stable, non-reversible identifier for the signing secret. It changes exactly
 * when `SIGNING_SECRET` is rotated, which is the moment every previously issued
 * access token stops verifying — the most common reason a client silently falls
 * back into an interactive re-authorization it cannot complete.
 */
export async function signingSecretFingerprint(env: Env): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    encoder.encode("signing-secret-fingerprint"),
  );
  return base64url(new Uint8Array(signature)).slice(0, 12);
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
    return new Response(
      "Authorization temporarily unavailable (rate limiter binding failed). Retry in a few seconds. / 授权服务暂时不可用，请几秒后重试。",
      {
        status: 503,
        headers: {
          "cache-control": "no-store",
          "content-type": "text/plain; charset=utf-8",
          "x-content-type-options": "nosniff",
          "x-mcp-error-code": "rate_limiter_unavailable",
        },
      },
    );
  }

  return new Response(
    `Too many authorization attempts from this IP. Retry in ${AUTHORIZE_RATE_LIMIT_PERIOD_SECONDS}s.
Your existing access token is unaffected — this is a throttle, not an expired session.
太多授权尝试（每 IP 每分钟 10 次）。请 ${AUTHORIZE_RATE_LIMIT_PERIOD_SECONDS} 秒后重试；已签发的访问令牌不受影响，这不是会话过期。`,
    {
      status: 429,
      headers: {
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
        "retry-after": String(AUTHORIZE_RATE_LIMIT_PERIOD_SECONDS),
        "x-content-type-options": "nosniff",
        "x-mcp-error-code": "rate_limited",
      },
    },
  );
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
        hint: 'This page is valid for about 10 minutes. After a successful authorization this browser is remembered for 30 days, so re-adding the connector will not ask for the PIN again. If you see "Session token is expired", restart the connector flow in Gemini.',
        label: "Authorization PIN",
        placeholder: "12-digit PIN",
        submit: "Authorize and continue",
      }
    : {
        lang: "zh-CN",
        title: "授权 Gemini GitHub MCP",
        description:
          "输入部署时生成的 12 位授权 PIN。授权后，Gemini 可调用 GitHub Remote MCP 的代码、Issue 与 PR 工具。",
        hint: "此页面约 10 分钟内有效。授权成功后本机将被记住 30 天，再次添加 Connector 时无需重输 PIN。若提示 Session token is expired，请回到 Gemini 重新添加 Connector。",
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

/**
 * Human-readable failure page for the browser-facing authorize endpoint.
 * Carries a machine-readable code so `wrangler tail` and client logs agree on
 * the reason instead of collapsing every failure into "authorization failed".
 */
function authorizationFailurePage(
  env: Env,
  english: boolean,
  status: number,
  code: string,
  title: string,
  hint: string,
): Response {
  const copy = english
    ? { heading: "Authorization could not start", action: "What to do" }
    : { heading: "授权未能开始", action: "处理方法" };
  return new Response(
    `<!doctype html>
<html lang="${english ? "en" : "zh-CN"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0d1117; color: #e6edf3; }
    main { width: min(520px, 100%); padding: 28px; border: 1px solid #30363d;
      border-radius: 16px; background: #161b22; }
    h1 { margin: 0 0 12px; font-size: 1.2rem; }
    p { color: #9da7b3; line-height: 1.55; margin: 0 0 14px; }
    code { padding: 2px 6px; border-radius: 5px; background: #0d1117; color: #79c0ff; }
    .code { font-size: .8rem; color: #8b949e; }
  </style>
</head>
<body>
  <main>
    <h1>${copy.heading}</h1>
    <p>${escapeHtml(title)}</p>
    <p><strong>${copy.action}:</strong> ${escapeHtml(hint)}</p>
    <p class="code">error_code: <code>${escapeHtml(code)}</code> · http_status: ${status}</p>
  </main>
</body>
</html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-mcp-error-code": code,
        ...authorizationHeaders(env),
      },
    },
  );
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

async function redirectWithAuthorizationCode(
  env: Env,
  params: URLSearchParams,
  redirectUri: string,
): Promise<Response> {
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

export async function authorizeRequest(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const english = prefersEnglish(request);
  if (request.method === "GET") {
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!isAllowedRedirect(env, redirectUri)) {
      return new Response("Unsupported redirect_uri", { status: 400 });
    }
    if (!hasValidPkce(params)) {
      return authorizationFailurePage(
        env,
        english,
        400,
        "pkce_required",
        english
          ? "This endpoint requires PKCE (code_challenge_method=S256)."
          : "该授权端点要求 PKCE（code_challenge_method=S256）。",
        english
          ? "This is a client implementation issue, not an expired session. The client must send code_challenge plus code_challenge_method=S256 when opening /authorize; update or re-register the connector, then retry."
          : "这是客户端实现问题，不是会话过期。客户端打开 /authorize 时必须携带 code_challenge 与 code_challenge_method=S256；请升级或重新注册 Connector 后重试。",
      );
    }
    if (params.get("prompt") !== "consent" && (await hasTrustedDevice(request, env))) {
      // Reinstall path: this browser already entered the PIN within the trust
      // window, so skip the form instead of making the user type it again.
      console.log(
        JSON.stringify({
          event: "authorize_auto_approved",
          reason: "device_trust_cookie",
          clientIdPrefix: (params.get("client_id") ?? "").slice(0, 14),
        }),
      );
      return redirectWithAuthorizationCode(env, params, redirectUri);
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
    return authorizationFailurePage(
      env,
      english,
      400,
      "pkce_required",
      english
        ? "This endpoint requires PKCE (code_challenge_method=S256)."
        : "该授权端点要求 PKCE（code_challenge_method=S256）。",
      english
        ? "This is a client implementation issue, not an expired session. The client must send code_challenge plus code_challenge_method=S256 when opening /authorize; update or re-register the connector, then retry."
        : "这是客户端实现问题，不是会话过期。客户端打开 /authorize 时必须携带 code_challenge 与 code_challenge_method=S256；请升级或重新注册 Connector 后重试。",
    );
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
  const issued = await redirectWithAuthorizationCode(env, params, redirectUri);
  const issuedHeaders = new Headers(issued.headers);
  issuedHeaders.append(
    "set-cookie",
    `${DEVICE_COOKIE_NAME}=${await deviceTrustCookie(
      env,
      Math.floor(Date.now() / 1000) + DEVICE_TRUST_SECONDS,
    )}; Path=/; Max-Age=${DEVICE_TRUST_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
  );
  return new Response(null, { status: issued.status, headers: issuedHeaders });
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

/** Machine-readable reasons a Bearer token was rejected. */
export type McpAuthErrorCode = "missing_token" | "invalid_token" | "token_expired";

/** Map a token verification failure onto a stable, client-consumable code. */
export function classifyMcpAuthError(error: unknown): McpAuthErrorCode {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message === "Expired token" ? "token_expired" : "invalid_token";
}

/**
 * Actionable next step per rejection reason. Clients that only surface
 * "connection timed out" cannot tell a missing token from a rotated signing
 * secret, so the body carries the answer instead.
 */
function authRejectionHint(code: McpAuthErrorCode, authorizeUrl: string): string {
  if (code === "missing_token") {
    return `No Bearer token was sent. Complete OAuth once by opening ${authorizeUrl} in a browser and entering the 12-digit ADMIN_PIN; the resulting token stays valid until SIGNING_SECRET changes.`;
  }
  return `The stored token no longer verifies (typically after a SIGNING_SECRET rotation). Re-add the connector so the client repeats OAuth at ${authorizeUrl}.`;
}

export function unauthorizedMcp(
  request: Request,
  detail: string,
  resourcePath = "/mcp",
  code: McpAuthErrorCode = "missing_token",
): Response {
  logAuthRejected({
    path: resourcePath,
    status: 401,
    reason: detail,
    hasAuthHeader: request.headers.has("authorization"),
  });
  const baseUrl = new URL(request.url).origin;
  const metadataSuffix = resourcePath === "/mcp" ? "" : resourcePath;
  const resourceMetadata = `${baseUrl}/.well-known/oauth-protected-resource${metadataSuffix}`;
  return json(
    {
      error: "unauthorized",
      error_code: code,
      error_description: detail,
      reauth_required: true,
      resource_metadata: resourceMetadata,
      hint: authRejectionHint(code, `${baseUrl}/authorize`),
    },
    {
      status: 401,
      headers: {
        ...CORS_HEADERS,
        "cache-control": "no-store",
        "x-mcp-error-code": code,
        // RFC 6750 §3: omit the error code when credentials are simply absent,
        // so clients start the discovery flow instead of treating it as a bad token.
        "www-authenticate":
          code === "missing_token"
            ? `Bearer resource_metadata="${resourceMetadata}"`
            : `Bearer resource_metadata="${resourceMetadata}", error="invalid_token"`,
      },
    },
  );
}
