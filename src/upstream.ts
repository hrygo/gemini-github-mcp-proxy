import { READ_ONLY_TOOL_NAME_RE } from "./mcp-normalize";
import { WORKER_VERSION } from "./types";

const SAFE_RETRY_RPC_METHODS = new Set([
  "initialize",
  "tools/list",
  "prompts/list",
  "prompts/get",
  "ping",
]);

export function isSafeToRetry(
  httpMethod: string,
  rpcMethod: string | undefined,
  toolName: string | undefined,
): boolean {
  const upperMethod = httpMethod.toUpperCase();
  if (upperMethod === "GET" || upperMethod === "HEAD") return true;
  if (upperMethod !== "POST") return false;
  if (rpcMethod && SAFE_RETRY_RPC_METHODS.has(rpcMethod)) return true;
  if (
    rpcMethod === "tools/call" &&
    toolName &&
    READ_ONLY_TOOL_NAME_RE.test(toolName)
  ) {
    return true;
  }
  return false;
}

export async function reinitializeUpstreamSession(
  upstreamUrl: string,
  baseHeaders: Headers,
): Promise<string | null> {
  const initHeaders = new Headers(baseHeaders);
  initHeaders.delete("mcp-session-id");
  initHeaders.set("content-type", "application/json");
  initHeaders.set("accept", "application/json, text/event-stream");
  try {
    const res = await fetch(upstreamUrl, {
      method: "POST",
      headers: initHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "proxy-reinit",
        method: "initialize",
        params: {
          protocolVersion:
            baseHeaders.get("mcp-protocol-version") || "2024-11-05",
          capabilities: {},
          clientInfo: { name: "gemini-github-mcp-proxy", version: WORKER_VERSION },
        },
      }),
      redirect: "manual",
    });
    const newSessionId = res.ok ? res.headers.get("mcp-session-id") : null;
    await res.body?.cancel();
    if (!newSessionId) return null;

    const notifHeaders = new Headers(initHeaders);
    notifHeaders.set("mcp-session-id", newSessionId);
    const notifRes = await fetch(upstreamUrl, {
      method: "POST",
      headers: notifHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      redirect: "manual",
    }).catch(() => null);
    await notifRes?.body?.cancel();

    return newSessionId;
  } catch {
    return null;
  }
}

export async function fetchUpstreamWithResilience(
  upstreamUrl: string,
  method: string,
  upstreamHeaders: Headers,
  rawBody: string | ArrayBuffer | undefined,
  rpcMethod: string | undefined,
  toolName?: string,
): Promise<{ response: Response; refreshedSessionId: string | null }> {
  const safeRetry = isSafeToRetry(method, rpcMethod, toolName);

  const doFetch = async (headers: Headers): Promise<Response> => {
    try {
      return await fetch(upstreamUrl, {
        method,
        headers,
        body: rawBody,
        redirect: "manual",
      });
    } catch (error) {
      if (!safeRetry) throw error;
      return await fetch(upstreamUrl, {
        method,
        headers,
        body: rawBody,
        redirect: "manual",
      });
    }
  };

  let upstream = await doFetch(upstreamHeaders);
  let refreshedSessionId: string | null = null;

  if (
    upstream.status === 404 &&
    upstreamHeaders.has("mcp-session-id") &&
    rpcMethod !== "initialize" &&
    method.toUpperCase() !== "DELETE"
  ) {
    const newSessionId = await reinitializeUpstreamSession(
      upstreamUrl,
      upstreamHeaders,
    );
    if (newSessionId) {
      await upstream.body?.cancel();
      refreshedSessionId = newSessionId;
      const retryHeaders = new Headers(upstreamHeaders);
      retryHeaders.set("mcp-session-id", newSessionId);
      upstream = await doFetch(retryHeaders);
    }
  }

  if (safeRetry && upstream.status === 429) {
    const rawRetryAfter = upstream.headers.get("retry-after");
    const retryAfterSec = rawRetryAfter ? Number.parseFloat(rawRetryAfter) : NaN;
    const delayMs = !rawRetryAfter
      ? 800
      : Number.isFinite(retryAfterSec) && retryAfterSec > 0 && retryAfterSec <= 3
        ? retryAfterSec * 1000
        : 0;
    if (delayMs > 0) {
      await upstream.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const retryHeaders = new Headers(upstreamHeaders);
      if (refreshedSessionId) {
        retryHeaders.set("mcp-session-id", refreshedSessionId);
      }
      upstream = await doFetch(retryHeaders);
    }
  }

  if (
    safeRetry &&
    (upstream.status === 502 ||
      upstream.status === 503 ||
      upstream.status === 504)
  ) {
    await upstream.body?.cancel();
    const retryHeaders = new Headers(upstreamHeaders);
    if (refreshedSessionId) {
      retryHeaders.set("mcp-session-id", refreshedSessionId);
    }
    upstream = await doFetch(retryHeaders);
  }

  return { response: upstream, refreshedSessionId };
}
