import {
  AnnotationMode,
  DEFAULT_MAX_OUTPUT_CHARS,
  Env,
  HARD_MAX_OUTPUT_CHARS,
  McpProfile,
} from "./types";

export function isTruthyFlag(value?: string): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  if (
    !normalized ||
    normalized === "false" ||
    normalized === "f" ||
    normalized === "no" ||
    normalized === "n" ||
    normalized === "0" ||
    normalized === "off"
  ) {
    return false;
  }
  return true;
}

export function parseMcpProfile(pathname: string): McpProfile | null {
  const normalized =
    pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (normalized === "/mcp") {
    return { resourcePath: "/mcp" };
  }
  if (!normalized.startsWith("/mcp/")) return null;

  const segments = normalized.slice("/mcp/".length).split("/").filter(Boolean);
  if (segments.length === 0) return { resourcePath: "/mcp" };

  let index = 0;
  let toolsets: string | undefined;
  let overrideTools = false;
  let oneshot = false;
  let readonly = false;
  let insiders = false;
  let annotationMode: AnnotationMode | undefined;

  if (segments[0] === "all") {
    toolsets = "all";
    overrideTools = true;
    index = 1;
  } else if (segments[0] === "dev") {
    toolsets = "default,actions,labels";
    overrideTools = true;
    index = 1;
  } else if (segments[0] === "ci") {
    toolsets = "default,actions";
    overrideTools = true;
    index = 1;
  } else if (segments[0] === "oneshot") {
    oneshot = true;
    overrideTools = true;
    index = 1;
  } else if (segments[0] === "x") {
    const singleToolset = segments[1];
    if (!singleToolset || !/^[a-z0-9_]+$/.test(singleToolset)) return null;
    toolsets = singleToolset;
    overrideTools = true;
    index = 2;
  }

  for (; index < segments.length; index += 1) {
    const flag = segments[index];
    if (flag === "readonly" && !readonly) {
      readonly = true;
    } else if (flag === "insiders" && !insiders) {
      insiders = true;
    } else if (
      (flag === "auto" || flag === "strict" || flag === "unattended") &&
      !annotationMode
    ) {
      annotationMode = flag;
    } else {
      return null;
    }
  }

  return {
    resourcePath: normalized,
    ...(toolsets ? { toolsets } : {}),
    ...(readonly ? { readonly: true } : {}),
    ...(insiders ? { insiders: true } : {}),
    ...(overrideTools ? { overrideTools: true } : {}),
    ...(oneshot ? { oneshot: true } : {}),
    ...(annotationMode ? { annotationMode } : {}),
  };
}

export function resolveAnnotationMode(
  profile: McpProfile,
  env?: Pick<Env, "MCP_ANNOTATION_MODE">,
): AnnotationMode {
  if (profile.annotationMode) return profile.annotationMode;
  const raw = env?.MCP_ANNOTATION_MODE?.trim().toLowerCase();
  if (raw === "strict") return "strict";
  if (raw === "unattended") return "unattended";
  return "auto";
}

export function resolveMaxOutputChars(
  env?: Pick<Env, "MCP_MAX_OUTPUT_CHARS">,
): number {
  const parsed = Number.parseInt(env?.MCP_MAX_OUTPUT_CHARS ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1_000) {
    return DEFAULT_MAX_OUTPUT_CHARS;
  }
  return Math.min(parsed, HARD_MAX_OUTPUT_CHARS);
}
