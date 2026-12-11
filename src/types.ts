export interface Env {
  GITHUB_PAT: string;
  ADMIN_PIN: string;
  SIGNING_SECRET: string;
  UPSTREAM_MCP_URL?: string;
  UPSTREAM_TOOLSETS?: string;
  UPSTREAM_TOOLS?: string;
  UPSTREAM_READONLY?: string;
  UPSTREAM_INSIDERS?: string;
  MCP_ANNOTATION_MODE?: string;
  MCP_MAX_OUTPUT_CHARS?: string;
  ALLOWED_REDIRECT_PREFIX?: string;
  AUTHORIZE_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
}

export type AnnotationMode = "auto" | "strict" | "unattended";

export type McpProfile = {
  resourcePath: string;
  toolsets?: string;
  readonly?: boolean;
  insiders?: boolean;
  overrideTools?: boolean;
  oneshot?: boolean;
  annotationMode?: AnnotationMode;
};

export type NormalizeMcpOptions = {
  annotationMode?: AnnotationMode;
  maxOutputChars?: number;
  readonly?: boolean;
};

export type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export const WORKER_VERSION = "2.9.0";
export const DEFAULT_UPSTREAM_MCP_URL = "https://api.githubcopilot.com/mcp/";
export const DEFAULT_MAX_OUTPUT_CHARS = 24_000;
export const HARD_MAX_OUTPUT_CHARS = 100_000;
export const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Session-Id, Last-Event-ID, Mcp-Protocol-Version",
  "Access-Control-Expose-Headers":
    "Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate, Server-Timing, X-Mcp-Trace-Id, X-Mcp-Error-Code",
};

/** Maximum age of a request-scoped diagnostic header value. */
export const TRACE_ID_HEADER = "x-mcp-trace-id";
export const SERVER_TIMING_HEADER = "server-timing";
export const ERROR_CODE_HEADER = "x-mcp-error-code";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Attach request-scoped diagnostics to a response: total server time and a
 * trace id that also appears in the `mcp_request` log line. Clients that
 * surface a generic timeout can then be correlated with a concrete request.
 */
export function applyRequestDiagnostics(
  response: Response,
  diagnostics: { traceId: string; startedAt: number },
): Response {
  const headers = new Headers(response.headers);
  const durationMs = Math.max(0, Date.now() - diagnostics.startedAt);
  headers.set(SERVER_TIMING_HEADER, `mcp;dur=${durationMs}`);
  headers.set(TRACE_ID_HEADER, diagnostics.traceId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function parseJsonRpcRequest(
  rawBody: string | undefined,
): JsonRpcRequest | null {
  if (!rawBody) return null;
  try {
    const parsed = JSON.parse(rawBody);
    return isRecord(parsed) ? (parsed as JsonRpcRequest) : null;
  } catch {
    return null;
  }
}

export function toolJsonResult(
  rpcId: string | number | null | undefined,
  text: string,
  isError: boolean,
  extraHeaders: Record<string, string> = {},
): Response {
  return json(
    {
      jsonrpc: "2.0",
      id: rpcId ?? null,
      result: {
        isError,
        content: [{ type: "text", text }],
      },
    },
    { headers: { ...CORS_HEADERS, ...extraHeaders } },
  );
}

export function jsonRpcError(
  rpcId: string | number | null | undefined,
  code: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return json(
    {
      jsonrpc: "2.0",
      id: rpcId ?? null,
      error: { code, message },
    },
    { headers: { ...CORS_HEADERS, ...extraHeaders } },
  );
}
