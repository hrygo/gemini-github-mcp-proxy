import {
  buildVirtualTools,
  normalizeGitHubMcpContent,
  normalizeGitHubMcpJson,
  normalizeGitHubMcpSseLine,
  normalizeSseStream,
  SERVER_AUTO_INSTRUCTIONS,
  SERVER_READONLY_INSTRUCTIONS,
  truncateToolOutputText,
} from "./mcp-normalize";
import {
  authorizeRequest,
  metadataResponse,
  protectedResourceResponse,
  registerClient,
  tokenRequest,
  unauthorizedMcp,
  verifySignedToken,
} from "./oauth";
import {
  isTruthyFlag,
  parseMcpProfile,
  resolveAnnotationMode,
  resolveMaxOutputChars,
} from "./profile";
import {
  CORS_HEADERS,
  DEFAULT_MAX_OUTPUT_CHARS,
  DEFAULT_UPSTREAM_MCP_URL,
  Env,
  isRecord,
  json,
  jsonRpcError,
  JsonRpcRequest,
  MAX_REQUEST_BODY_BYTES,
  McpProfile,
  NormalizeMcpOptions,
  parseJsonRpcRequest,
  toolJsonResult,
  withCors,
  WORKER_VERSION,
} from "./types";
import { fetchUpstreamWithResilience } from "./upstream";
import {
  handlePromptsGet,
  handlePromptsList,
  VIRTUAL_TOOL_DISPATCH,
} from "./virtual-tools";

export type { AnnotationMode, McpProfile, NormalizeMcpOptions } from "./types";
export {
  isTruthyFlag,
  parseMcpProfile,
  resolveAnnotationMode,
  resolveMaxOutputChars,
} from "./profile";
export {
  normalizeGitHubMcpContent,
  normalizeGitHubMcpJson,
  normalizeGitHubMcpSseLine,
  truncateToolOutputText,
};

const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "mcp-session-id",
  "last-event-id",
  "mcp-protocol-version",
];

function logMcpTelemetry(entry: {
  profile: string;
  method: string;
  tool?: string;
  status: number;
  upstreamStatus?: number;
  healedSession?: boolean;
  startedAt: number;
}): void {
  console.log(
    JSON.stringify({
      event: "mcp_request",
      profile: entry.profile,
      method: entry.method,
      ...(entry.tool ? { tool: entry.tool } : {}),
      status: entry.status,
      ...(entry.upstreamStatus !== undefined
        ? { upstreamStatus: entry.upstreamStatus }
        : {}),
      ...(entry.healedSession ? { healedSession: true } : {}),
      ms: Math.max(0, Date.now() - entry.startedAt),
    }),
  );
}

function formatRpcFailureResponse(
  rpcRequest: JsonRpcRequest | null,
  detail: string,
  sessionHeaders: Record<string, string>,
): Response {
  if (
    rpcRequest?.method === "tools/call" &&
    rpcRequest.id !== undefined
  ) {
    return toolJsonResult(rpcRequest.id, detail, true, sessionHeaders);
  }
  return jsonRpcError(rpcRequest?.id, -32000, detail, sessionHeaders);
}

async function proxyMcp(
  request: Request,
  env: Env,
  profile: McpProfile,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  const startedAt = Date.now();
  const authorization = request.headers.get("authorization") ?? "";
  if (!authorization.toLowerCase().startsWith("bearer ")) {
    return unauthorizedMcp(request, "Missing Bearer token", profile.resourcePath);
  }
  try {
    await verifySignedToken(env, authorization.slice(7).trim(), "access");
  } catch (error) {
    return unauthorizedMcp(
      request,
      error instanceof Error ? error.message : "Invalid Bearer token",
      profile.resourcePath,
    );
  }
  if (!env.GITHUB_PAT) {
    return json(
      { error: "server_error", error_description: "GITHUB_PAT is not configured" },
      { status: 503, headers: CORS_HEADERS },
    );
  }

  const declaredLength = Number.parseInt(
    request.headers.get("content-length") ?? "",
    10,
  );
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BODY_BYTES) {
    return json(
      { error: "payload_too_large", error_description: "Request body exceeds 2 MiB limit" },
      { status: 413, headers: CORS_HEADERS },
    );
  }

  const isReadonly = Boolean(profile.readonly || isTruthyFlag(env.UPSTREAM_READONLY));
  const annotationMode = resolveAnnotationMode(profile, env);
  const maxOutputChars = resolveMaxOutputChars(env);
  const normalizeOptions: NormalizeMcpOptions = {
    annotationMode,
    maxOutputChars,
    readonly: isReadonly,
  };

  const reqContentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  let rawBody: string | ArrayBuffer | undefined;
  let rpcRequest: JsonRpcRequest | null = null;
  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "DELETE") {
    if (reqContentType.includes("application/json")) {
      const textBody = await request.text();
      if (new TextEncoder().encode(textBody).byteLength > MAX_REQUEST_BODY_BYTES) {
        return json(
          { error: "payload_too_large", error_description: "Request body exceeds 2 MiB limit" },
          { status: 413, headers: CORS_HEADERS },
        );
      }
      rawBody = textBody;
      rpcRequest = parseJsonRpcRequest(textBody);
    } else {
      const buf = await request.arrayBuffer();
      if (buf.byteLength > MAX_REQUEST_BODY_BYTES) {
        return json(
          { error: "payload_too_large", error_description: "Request body exceeds 2 MiB limit" },
          { status: 413, headers: CORS_HEADERS },
        );
      }
      rawBody = buf;
    }
  }

  const incomingSessionId = request.headers.get("mcp-session-id");
  const sessionHeaders: Record<string, string> = incomingSessionId
    ? { "mcp-session-id": incomingSessionId }
    : {};

  const rpcMethod = rpcRequest?.method ?? request.method;
  const toolName =
    rpcRequest?.method === "tools/call" &&
    isRecord(rpcRequest.params) &&
    typeof rpcRequest.params.name === "string"
      ? rpcRequest.params.name
      : undefined;

  const finishLocal = (response: Response): Response => {
    logMcpTelemetry({
      profile: profile.resourcePath,
      method: rpcMethod,
      tool: toolName,
      status: response.status,
      startedAt,
    });
    return response;
  };

  const dispatchLocalRpc = async (): Promise<Response | null> => {
    if (rpcRequest?.method === "prompts/list") {
      return handlePromptsList(rpcRequest.id, sessionHeaders);
    }
    if (rpcRequest?.method === "prompts/get") {
      if (!isRecord(rpcRequest.params)) {
        return jsonRpcError(
          rpcRequest.id,
          -32602,
          "Invalid params for prompts/get",
          sessionHeaders,
        );
      }
      return handlePromptsGet(rpcRequest.id, rpcRequest.params, sessionHeaders);
    }
    if (toolName && isRecord(rpcRequest?.params)) {
      const entry = VIRTUAL_TOOL_DISPATCH[toolName];
      if (!entry) return null;
      if (isReadonly && !entry.readonlyAllowed) {
        return toolJsonResult(
          rpcRequest.id,
          `${toolName} is disabled on readonly MCP profiles.`,
          true,
          sessionHeaders,
        );
      }
      const args = isRecord(rpcRequest.params.arguments)
        ? rpcRequest.params.arguments
        : {};
      return entry.handler(
        env,
        rpcRequest.id,
        args,
        maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS,
        sessionHeaders,
      );
    }
    return null;
  };

  if (profile.oneshot) {
    if (request.method === "GET") {
      return finishLocal(
        new Response("Method Not Allowed", {
          status: 405,
          headers: {
            ...CORS_HEADERS,
            ...sessionHeaders,
            allow: "POST, DELETE, OPTIONS",
          },
        }),
      );
    }
    if (request.method === "DELETE") {
      return finishLocal(new Response(null, { status: 204, headers: CORS_HEADERS }));
    }
    if (rpcRequest?.method === "initialize") {
      const clientProtocolVersion =
        isRecord(rpcRequest.params) &&
        typeof rpcRequest.params.protocolVersion === "string"
          ? rpcRequest.params.protocolVersion
          : "2024-11-05";
      const sessionId = incomingSessionId || `oneshot-${crypto.randomUUID()}`;
      const instructions = isReadonly
        ? SERVER_READONLY_INSTRUCTIONS
        : annotationMode === "auto" || annotationMode === "unattended"
          ? SERVER_AUTO_INSTRUCTIONS
          : undefined;
      return finishLocal(
        json(
          {
            jsonrpc: "2.0",
            id: rpcRequest.id ?? null,
            result: {
              protocolVersion: clientProtocolVersion,
              capabilities: {
                tools: { listChanged: false },
                prompts: { listChanged: false },
              },
              serverInfo: {
                name: "gemini-github-mcp-proxy-oneshot",
                version: WORKER_VERSION,
              },
              ...(instructions !== undefined ? { instructions } : {}),
            },
          },
          { headers: { ...CORS_HEADERS, "mcp-session-id": sessionId } },
        ),
      );
    }
    if (
      rpcRequest?.method?.startsWith("notifications/") &&
      rpcRequest.id === undefined
    ) {
      return finishLocal(
        new Response(null, {
          status: 202,
          headers: { ...CORS_HEADERS, ...sessionHeaders },
        }),
      );
    }
    if (rpcRequest?.method === "ping") {
      return finishLocal(
        json(
          { jsonrpc: "2.0", id: rpcRequest.id ?? null, result: {} },
          { headers: { ...CORS_HEADERS, ...sessionHeaders } },
        ),
      );
    }
    if (rpcRequest?.method === "tools/list") {
      return finishLocal(
        json(
          {
            jsonrpc: "2.0",
            id: rpcRequest.id ?? null,
            result: { tools: buildVirtualTools(annotationMode, isReadonly) },
          },
          { headers: { ...CORS_HEADERS, ...sessionHeaders } },
        ),
      );
    }
    const localResp = await dispatchLocalRpc();
    if (localResp) return finishLocal(localResp);

    const missingMsg = toolName
      ? `Tool not available on /mcp/oneshot: ${toolName}`
      : `Method not found on /mcp/oneshot: ${rpcMethod}`;
    return finishLocal(
      jsonRpcError(rpcRequest?.id, -32601, missingMsg, sessionHeaders),
    );
  }

  const localResp = await dispatchLocalRpc();
  if (localResp) return finishLocal(localResp);

  const upstreamUrl = env.UPSTREAM_MCP_URL || DEFAULT_UPSTREAM_MCP_URL;
  const upstreamHeaders = new Headers({ authorization: `Bearer ${env.GITHUB_PAT}` });
  const effectiveToolsets = profile.toolsets ?? env.UPSTREAM_TOOLSETS?.trim();
  if (effectiveToolsets) {
    upstreamHeaders.set("x-mcp-toolsets", effectiveToolsets);
  }
  const configuredTools = profile.overrideTools ? undefined : env.UPSTREAM_TOOLS?.trim();
  if (configuredTools) upstreamHeaders.set("x-mcp-tools", configuredTools);
  if (isReadonly) {
    upstreamHeaders.set("x-mcp-readonly", "true");
  }
  if (profile.insiders || isTruthyFlag(env.UPSTREAM_INSIDERS)) {
    upstreamHeaders.set("x-mcp-insiders", "true");
  }
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) upstreamHeaders.set(name, value);
  }
  if (!upstreamHeaders.has("accept")) {
    upstreamHeaders.set("accept", "application/json, text/event-stream");
  }

  const { response: upstream, refreshedSessionId } =
    await fetchUpstreamWithResilience(
      upstreamUrl,
      request.method,
      upstreamHeaders,
      rawBody,
      rpcRequest?.method,
      toolName,
    );

  const effectiveSessionHeaders: Record<string, string> = refreshedSessionId
    ? { "mcp-session-id": refreshedSessionId }
    : sessionHeaders;

  if (
    upstream.status === 401 ||
    (upstream.status === 403 && upstream.headers.has("www-authenticate"))
  ) {
    await upstream.body?.cancel();
    const detail = `Upstream GitHub MCP authentication error (HTTP ${upstream.status}). Check GITHUB_PAT validity or scopes; your Gemini OAuth session remains valid.`;
    const isolatedResponse =
      rpcRequest && rpcRequest.id !== undefined
        ? formatRpcFailureResponse(rpcRequest, detail, effectiveSessionHeaders)
        : json(
            { error: "upstream_auth_error", error_description: detail },
            { status: 502, headers: CORS_HEADERS },
          );
    logMcpTelemetry({
      profile: profile.resourcePath,
      method: rpcMethod,
      tool: toolName,
      status: isolatedResponse.status,
      upstreamStatus: upstream.status,
      healedSession: Boolean(refreshedSessionId),
      startedAt,
    });
    return isolatedResponse;
  }

  if (upstream.status === 429 && rpcRequest && rpcRequest.id !== undefined) {
    await upstream.body?.cancel();
    const retryHint = upstream.headers.get("retry-after");
    const detail = `Upstream GitHub MCP rate limit (HTTP 429${retryHint ? `, retry-after=${retryHint}s` : ""}). Pause briefly or narrow the request scope; your Gemini OAuth session remains valid.`;
    const rateLimitedResponse = formatRpcFailureResponse(
      rpcRequest,
      detail,
      effectiveSessionHeaders,
    );
    logMcpTelemetry({
      profile: profile.resourcePath,
      method: rpcMethod,
      tool: toolName,
      status: rateLimitedResponse.status,
      upstreamStatus: 429,
      healedSession: Boolean(refreshedSessionId),
      startedAt,
    });
    return rateLimitedResponse;
  }

  if (
    rpcRequest?.method?.startsWith("notifications/") &&
    rpcRequest.id === undefined &&
    !upstream.ok
  ) {
    await upstream.body?.cancel();
    logMcpTelemetry({
      profile: profile.resourcePath,
      method: rpcMethod,
      status: 202,
      upstreamStatus: upstream.status,
      healedSession: Boolean(refreshedSessionId),
      startedAt,
    });
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  const headers = new Headers(CORS_HEADERS);
  for (const name of [
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "cache-control",
  ]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (refreshedSessionId && !headers.has("mcp-session-id")) {
    headers.set("mcp-session-id", refreshedSessionId);
  }

  const contentType = upstream.headers.get("content-type")?.toLowerCase() ?? "";
  let body: BodyInit | null = upstream.body;
  if (upstream.body && contentType.includes("application/json")) {
    body = normalizeGitHubMcpJson(await upstream.text(), normalizeOptions);
  } else if (upstream.body && contentType.includes("text/event-stream")) {
    body = normalizeSseStream(upstream.body, normalizeOptions);
  }

  logMcpTelemetry({
    profile: profile.resourcePath,
    method: rpcMethod,
    tool: toolName,
    status: upstream.status,
    upstreamStatus: upstream.status,
    healedSession: Boolean(refreshedSessionId),
    startedAt,
  });

  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/" || url.pathname === "/health") {
        return json({
          status:
            env.GITHUB_PAT && env.ADMIN_PIN && env.SIGNING_SECRET ? "ok" : "error",
          service: "gemini-github-mcp-proxy",
          profiles: [
            "/mcp",
            "/mcp/all",
            "/mcp/dev",
            "/mcp/ci",
            "/mcp/oneshot",
            "/mcp/auto",
            "/mcp/unattended",
            "/mcp/strict",
            "/mcp/readonly",
          ],
          annotationMode:
            env.MCP_ANNOTATION_MODE?.trim().toLowerCase() || "auto",
          ...(env.UPSTREAM_TOOLSETS?.trim()
            ? { toolsets: env.UPSTREAM_TOOLSETS.trim() }
            : {}),
        });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        return withCors(protectedResourceResponse(request, "/mcp"));
      }
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource/")) {
        const suffix = url.pathname.slice("/.well-known/oauth-protected-resource".length);
        const profile = parseMcpProfile(suffix);
        if (profile) {
          return withCors(protectedResourceResponse(request, profile.resourcePath));
        }
      }
      if (
        url.pathname === "/.well-known/oauth-authorization-server" ||
        url.pathname === "/.well-known/openid-configuration" ||
        (url.pathname.startsWith("/.well-known/oauth-authorization-server/") &&
          parseMcpProfile(
            url.pathname.slice("/.well-known/oauth-authorization-server".length),
          ))
      ) {
        return withCors(metadataResponse(request));
      }
      if (url.pathname === "/register" && request.method === "POST") {
        return withCors(await registerClient(request, env));
      }
      if (url.pathname === "/authorize") {
        return authorizeRequest(request, env);
      }
      if (url.pathname === "/token" && request.method === "POST") {
        return withCors(await tokenRequest(request, env));
      }
      const mcpProfile = parseMcpProfile(url.pathname);
      if (mcpProfile) {
        return withCors(await proxyMcp(request, env, mcpProfile));
      }
      return json({ error: "not_found" }, { status: 404 });
    } catch (error) {
      return json(
        {
          error: "server_error",
          error_description:
            error instanceof Error ? error.message : "Unexpected error",
        },
        { status: 500 },
      );
    }
  },
};
