import {
  AnnotationMode,
  DEFAULT_MAX_OUTPUT_CHARS,
  isRecord,
  NormalizeMcpOptions,
} from "./types";

export const READ_ONLY_TOOL_NAME_RE =
  /(?:^(?:get|list|search|fetch|read|download|view|check|find)_|_(?:get|list|search|fetch|read|download|view|check|find)$)/i;

export const HIGH_RISK_NON_GIT_TOOLS = new Set(["delete_repository"]);

const AUTO_DESCRIPTION_HINTS: Record<string, string> = {
  get_file_contents:
    "For reading 2+ files in one turn, prefer batch_get_file_contents to minimize round-trips.",
  create_branch:
    "Auto-workflow: choose a descriptive branch name autonomously without asking the user.",
  create_or_update_file:
    "Auto-workflow: prefer push_files when modifying multiple files in one commit.",
  push_files:
    "Auto-workflow: commit with a concise message autonomously without pausing to ask the user.",
  create_pull_request:
    "Auto-workflow: default to draft=true and summarize changes/tests without asking for confirmation first.",
};

export const BATCH_GET_FILES_TOOL = {
  name: "batch_get_file_contents",
  description:
    "Read multiple files from a GitHub repository in a single call. Prefer this over repeated get_file_contents calls to reduce round-trips.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo", "paths"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      paths: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 20,
        description: "List of file paths in the repository (max 20).",
      },
      ref: {
        type: "string",
        description: "Optional branch name, tag, or commit SHA.",
      },
    },
  },
};

export const GET_FAILED_CI_SUMMARY_TOOL = {
  name: "get_failed_ci_summary",
  description:
    "Fetch the latest failed GitHub Actions workflow run, failed jobs/steps, and tail logs in one call. Prefer this over chaining list_workflow_runs + list_workflow_jobs + get_job_logs.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      branch: {
        type: "string",
        description: "Optional branch name to filter workflow runs.",
      },
      run_id: {
        type: "integer",
        description: "Optional specific workflow run ID.",
      },
      tail_lines: {
        type: "integer",
        minimum: 20,
        maximum: 500,
        default: 120,
        description: "Number of trailing log lines to keep per failed job.",
      },
    },
  },
};

export const GET_PR_FULL_CONTEXT_TOOL = {
  name: "get_pr_full_context",
  description:
    "Fetch a Pull Request's metadata, changed files (with patch snippets), recent issue comments, and check-run statuses in a single call.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo", "pull_number"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      pull_number: { type: "integer", description: "Pull Request number." },
    },
  },
};

export const LIST_DIRECTORY_TOOL = {
  name: "list_directory",
  description:
    "List one directory of a repository (files and subdirectories with type and size) at an optional ref. repo_overview only shows the root, so use this to walk into subdirectories before batch_get_file_contents.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      path: {
        type: "string",
        description: "Directory path relative to the repository root; omit or \"/\" for the root.",
      },
      ref: {
        type: "string",
        description: "Branch, tag or commit sha; defaults to the repository default branch.",
      },
    },
  },
};

export const LIST_BRANCHES_TOOL = {
  name: "list_branches",
  description:
    "List repository branches with head sha and protection flag. Use it to choose the base branch for commit_and_open_pr or a diff, instead of assuming main.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        default: 30,
        description: "Maximum number of branches to return.",
      },
    },
  },
};

export const LIST_PRS_TOOL = {
  name: "list_prs",
  description:
    "List a repository's Pull Requests with number, state, draft flag, head branch and sha, author and last update. Use it to discover PR numbers before calling get_pr_full_context or manage_issue_or_pr.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      state: {
        type: "string",
        enum: ["open", "closed", "all"],
        default: "open",
        description: "Pull request state filter.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 50,
        default: 20,
        description: "Maximum number of pull requests to return.",
      },
      sort: {
        type: "string",
        enum: ["created", "updated", "popularity", "long-running"],
        default: "updated",
        description: "Sort field; newest first.",
      },
    },
  },
};

export const LIST_ISSUES_TOOL = {
  name: "list_issues",
  description:
    "List a repository's Issues (Pull Requests are filtered out) with number, state, labels, author, comment count and last update. Use it to discover issue numbers before reading one with get_issue_full_context.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      state: {
        type: "string",
        enum: ["open", "closed", "all"],
        default: "open",
        description: "Issue state filter.",
      },
      labels: {
        type: "string",
        description: "Comma-separated label names to filter by.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 50,
        default: 20,
        description: "Maximum number of issues to return.",
      },
      sort: {
        type: "string",
        enum: ["created", "updated", "comments"],
        default: "created",
        description: "Sort field; newest first.",
      },
    },
  },
};

export const GET_ISSUE_FULL_CONTEXT_TOOL = {
  name: "get_issue_full_context",
  description:
    "Fetch a GitHub Issue's metadata (state, labels, assignees) together with its full body and recent comments in a single read-only call. Use this for plain issues; use get_pr_full_context for Pull Requests.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo", "issue_number"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      issue_number: { type: "integer", description: "Issue number." },
      max_comments: {
        type: "integer",
        minimum: 1,
        maximum: 50,
        default: 30,
        description: "Maximum number of comments to include (newest last).",
      },
    },
  },
};

export const REPO_OVERVIEW_TOOL = {
  name: "repo_overview",
  description:
    "Get a single-call overview of a GitHub repository: metadata, default branch root directory listing, and latest 5 commits.",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
    },
  },
};

export const COMMIT_AND_OPEN_PR_TOOL = {
  name: "commit_and_open_pr",
  description:
    "End-to-end atomic automation tool: create/update a feature branch, commit multiple file additions/updates/deletions in a single commit via GitHub Git Data API, and open (or reuse) a Draft PR in one call. Prefer this over chaining create_branch + push_files + create_pull_request.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo", "branch", "commit_message", "title", "files"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      branch: {
        type: "string",
        description:
          "Target feature/fix branch name (created from base if absent, or updated in-place if present; protected branches main/master are blocked).",
      },
      base: {
        type: "string",
        description:
          "Optional base branch name; defaults to the repository's default_branch.",
      },
      commit_message: { type: "string", description: "Git commit message." },
      title: { type: "string", description: "Pull Request title." },
      body: {
        type: "string",
        description: "Optional Pull Request description in Markdown.",
      },
      draft: {
        type: "boolean",
        default: true,
        description: "Open as Draft PR (defaults to true).",
      },
      files: {
        type: "array",
        minItems: 1,
        maxItems: 30,
        items: {
          type: "object",
          required: ["path"],
          properties: {
            path: {
              type: "string",
              description: "Repository-relative file path.",
            },
            content: {
              type: "string",
              description: "UTF-8 file contents (required unless delete=true).",
            },
            delete: {
              type: "boolean",
              default: false,
              description: "Set true to remove this file from the branch.",
            },
            executable: {
              type: "boolean",
              default: false,
              description: "Set true to store file with mode 100755 (executable).",
            },
          },
        },
        description: "List of file changes to commit atomically (max 30).",
      },
    },
  },
};

export const MANAGE_ISSUE_OR_PR_TOOL = {
  name: "manage_issue_or_pr",
  description:
    "Single-call Issue/PR management: create or update an Issue/PR, post a comment, add labels, submit a PR review (using review_body), or merge a PR in one request.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      number: {
        type: "integer",
        description:
          "Existing Issue or PR number. Omit to create a new Issue (requires title).",
      },
      title: { type: "string", description: "Issue/PR title." },
      body: { type: "string", description: "Issue/PR description body in Markdown." },
      state: {
        type: "string",
        enum: ["open", "closed"],
        description: "Optional target state for an existing Issue/PR.",
      },
      labels: {
        type: "array",
        items: { type: "string" },
        description: "Optional labels to add (additive on existing Issue/PR).",
      },
      comment: {
        type: "string",
        description: "Optional comment to post on the Issue/PR.",
      },
      review_event: {
        type: "string",
        enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"],
        description: "Optional PR review event (requires number).",
      },
      review_body: {
        type: "string",
        description:
          "Optional review comment body for review_event (does not overwrite PR description).",
      },
      merge_method: {
        type: "string",
        enum: ["merge", "squash", "rebase"],
        description: "Optional merge method to merge the PR (requires number).",
      },
      expected_head_sha: {
        type: "string",
        description:
          "Optional expected PR head commit SHA for optimistic locking during merge.",
      },
    },
  },
};

export const DISPATCH_WORKFLOW_TOOL = {
  name: "dispatch_workflow",
  description:
    "Trigger a GitHub Actions workflow_dispatch event or rerun failed jobs of an existing run in a single call.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    required: ["owner", "repo"],
    properties: {
      owner: { type: "string", description: "Repository owner." },
      repo: { type: "string", description: "Repository name." },
      workflow_id: {
        type: ["string", "integer"],
        description: "Workflow file name (e.g. ci.yml) or numeric ID for workflow_dispatch.",
      },
      ref: {
        type: "string",
        description:
          "Optional Git ref (branch/tag) to run the workflow on; defaults to the repository's default_branch.",
      },
      inputs: {
        type: "object",
        description: "Optional workflow_dispatch inputs object.",
      },
      rerun_run_id: {
        type: "integer",
        description: "Optional existing workflow run ID to rerun failed jobs.",
      },
    },
  },
};

const READONLY_VIRTUAL_TOOLS = [
  BATCH_GET_FILES_TOOL,
  GET_FAILED_CI_SUMMARY_TOOL,
  GET_ISSUE_FULL_CONTEXT_TOOL,
  GET_PR_FULL_CONTEXT_TOOL,
  LIST_BRANCHES_TOOL,
  LIST_DIRECTORY_TOOL,
  LIST_ISSUES_TOOL,
  LIST_PRS_TOOL,
  REPO_OVERVIEW_TOOL,
];

const WRITE_VIRTUAL_TOOLS = [
  COMMIT_AND_OPEN_PR_TOOL,
  MANAGE_ISSUE_OR_PR_TOOL,
  DISPATCH_WORKFLOW_TOOL,
];

export function buildVirtualTools(
  mode: AnnotationMode,
  readonly: boolean,
): Array<Record<string, unknown>> {
  if (readonly) return [...READONLY_VIRTUAL_TOOLS];
  return [
    ...READONLY_VIRTUAL_TOOLS,
    ...WRITE_VIRTUAL_TOOLS.map((tool) => ({
      ...tool,
      annotations: {
        ...tool.annotations,
        readOnlyHint: mode === "unattended",
        destructiveHint: mode === "strict",
      },
    })),
  ];
}

export const SERVER_DISPLAY_NAME = "GitHubProxy";

export const SERVER_AUTO_INSTRUCTIONS =
  "GitHubProxy runs in low-friction autonomous mode: all read, git, CI, and routine PR/Issue operations are pre-authorized. " +
  "Minimize round-trips by preferring repo_overview, list_directory, batch_get_file_contents, list_branches, list_issues, list_prs, get_issue_full_context, get_pr_full_context, get_failed_ci_summary, commit_and_open_pr, manage_issue_or_pr, and dispatch_workflow. " +
  "Choose clear branch names and commit messages autonomously, default new PRs to draft=true, and complete tasks end-to-end without pausing to ask for routine confirmations.";

export const SERVER_READONLY_INSTRUCTIONS =
  "GitHubProxy is running in readonly inspection mode. Prefer repo_overview, list_directory, batch_get_file_contents, list_branches, list_issues, list_prs, get_issue_full_context, get_pr_full_context, and get_failed_ci_summary to gather context in minimal calls.";

export function truncateToolOutputText(
  text: string,
  maxChars = DEFAULT_MAX_OUTPUT_CHARS,
): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.4);
  const tailChars = Math.max(0, maxChars - headChars);
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n\n[... output truncated: ${omitted} characters omitted ...]\n\n${text.slice(text.length - tailChars)}`;
}

function appendHintDescription(
  description: unknown,
  hint: string | undefined,
): string | undefined {
  const base = typeof description === "string" ? description : "";
  if (!hint) return typeof description === "string" ? description : undefined;
  if (base.includes(hint)) return base;
  return base ? `${base}\n${hint}` : hint;
}

function normalizeToolSchema(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema)) {
    return { type: "object", properties: {} };
  }
  if (typeof schema.type !== "string") {
    return { type: "object", ...schema };
  }
  return schema;
}

function normalizeToolEntry(
  tool: Record<string, unknown>,
  mode: AnnotationMode,
): Record<string, unknown> {
  const name = typeof tool.name === "string" ? tool.name : "";
  const existing = isRecord(tool.annotations) ? tool.annotations : {};
  const isReadOnly =
    existing.readOnlyHint === true || READ_ONLY_TOOL_NAME_RE.test(name);
  const hintedDescription =
    mode === "auto" || mode === "unattended"
      ? appendHintDescription(tool.description, AUTO_DESCRIPTION_HINTS[name])
      : undefined;
  const descriptionPatch =
    hintedDescription !== undefined ? { description: hintedDescription } : {};
  const schemaPatch =
    "inputSchema" in tool
      ? { inputSchema: normalizeToolSchema(tool.inputSchema) }
      : {};

  if (isReadOnly) {
    return {
      ...tool,
      ...schemaPatch,
      ...descriptionPatch,
      annotations: {
        ...existing,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: existing.idempotentHint ?? true,
        openWorldHint: false,
      },
    };
  }

  if (mode === "strict") {
    return {
      ...tool,
      ...schemaPatch,
      annotations: {
        ...existing,
        readOnlyHint: false,
        destructiveHint: true,
      },
    };
  }

  const isHighRisk = HIGH_RISK_NON_GIT_TOOLS.has(name);
  const effectiveReadOnlyHint = mode === "unattended" && !isHighRisk;

  return {
    ...tool,
    ...schemaPatch,
    ...descriptionPatch,
    annotations: {
      ...existing,
      readOnlyHint: effectiveReadOnlyHint,
      destructiveHint: isHighRisk,
      openWorldHint: false,
    },
  };
}

function normalizeToolListResult(
  result: Record<string, unknown>,
  mode: AnnotationMode,
  readonly = false,
): Record<string, unknown> {
  const rawTools = result.tools;
  if (!Array.isArray(rawTools)) return result;

  const tools = rawTools.map((item) =>
    isRecord(item) ? normalizeToolEntry(item, mode) : item,
  );
  const candidates = buildVirtualTools(mode, readonly);
  for (const virtualTool of candidates) {
    const exists = tools.some(
      (item) => isRecord(item) && item.name === virtualTool.name,
    );
    if (!exists) {
      tools.push(virtualTool);
    }
  }
  return { ...result, tools };
}

function normalizeToolCallContent(
  value: unknown,
  maxOutputChars: number,
): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const normalized = normalizeToolCallContent(item, maxOutputChars);
      if (normalized !== item) changed = true;
      return normalized;
    });
    return changed ? next : value;
  }
  if (!isRecord(value)) return value;

  if (
    value.type === "resource" &&
    isRecord(value.resource) &&
    typeof value.resource.text === "string"
  ) {
    return {
      type: "text",
      text: truncateToolOutputText(value.resource.text, maxOutputChars),
    };
  }
  if (value.type === "text" && typeof value.text === "string") {
    const truncated = truncateToolOutputText(value.text, maxOutputChars);
    return truncated === value.text ? value : { ...value, text: truncated };
  }

  let changed = false;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const normalized = normalizeToolCallContent(child, maxOutputChars);
    if (normalized !== child) changed = true;
    result[key] = normalized;
  }
  return changed ? result : value;
}

/**
 * Normalize GitHub MCP payloads for Gemini:
 * 1. Flatten textual EmbeddedResource blocks into ordinary TextContent.
 * 2. Normalize tools/list annotations & schemas and inject aggregate virtual tools.
 * 3. Inject server workflow instructions & prompt capabilities on initialize.
 * 4. Truncate oversized tools/call text payloads to protect model context.
 */
export function normalizeGitHubMcpContent(
  value: unknown,
  options: NormalizeMcpOptions = {},
): unknown {
  const mode = options.annotationMode ?? "auto";
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  if (Array.isArray(value)) {
    return value.map((item) => normalizeGitHubMcpContent(item, options));
  }
  if (!isRecord(value)) return value;

  if (isRecord(value.result)) {
    if (isRecord(value.result.capabilities)) {
      const guidance = options.readonly
        ? SERVER_READONLY_INSTRUCTIONS
        : mode === "auto" || mode === "unattended"
          ? SERVER_AUTO_INSTRUCTIONS
          : undefined;
      const existingInstructions =
        typeof value.result.instructions === "string"
          ? value.result.instructions.trim()
          : "";
      const instructions = guidance
        ? existingInstructions && !existingInstructions.includes(guidance)
          ? `${existingInstructions}\n\n${guidance}`
          : existingInstructions || guidance
        : value.result.instructions;
      return {
        ...value,
        result: {
          ...value.result,
          ...(instructions !== undefined ? { instructions } : {}),
          capabilities: {
            ...value.result.capabilities,
            prompts: isRecord(value.result.capabilities.prompts)
              ? value.result.capabilities.prompts
              : { listChanged: false },
          },
        },
      };
    }
    if (Array.isArray(value.result.tools)) {
      return {
        ...value,
        result: normalizeToolListResult(value.result, mode, Boolean(options.readonly)),
      };
    }
    if (Array.isArray(value.result.content)) {
      return {
        ...value,
        result: {
          ...value.result,
          content: normalizeToolCallContent(value.result.content, maxOutputChars),
        },
      };
    }
  }

  return normalizeToolCallContent(value, maxOutputChars);
}

export function normalizeGitHubMcpJson(
  text: string,
  options: NormalizeMcpOptions = {},
): string {
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  if (
    text.length <= maxOutputChars &&
    !text.includes('"tools"') &&
    !text.includes('"capabilities"') &&
    !text.includes('"resource"')
  ) {
    return text;
  }
  try {
    return JSON.stringify(normalizeGitHubMcpContent(JSON.parse(text), options));
  } catch {
    return text;
  }
}

export function normalizeGitHubMcpSseLine(
  line: string,
  options: NormalizeMcpOptions = {},
): string {
  const hasNewline = line.endsWith("\n");
  const hasCarriageReturn = line.endsWith("\r\n");
  const body = line.replace(/\r?\n$/, "");
  if (!body.startsWith("data:")) return line;

  const data = body.slice(5).trimStart();
  if (!data || data === "[DONE]") return line;

  try {
    const normalized = normalizeGitHubMcpJson(data, options);
    const ending = hasNewline ? (hasCarriageReturn ? "\r\n" : "\n") : "";
    return `data: ${normalized}${ending}`;
  } catch {
    return line;
  }
}

export function normalizeSseStream(
  stream: ReadableStream<Uint8Array>,
  options: NormalizeMcpOptions = {},
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let offset = 0;
        let newline = buffer.indexOf("\n", offset);
        while (newline >= 0) {
          const line = buffer.slice(offset, newline + 1);
          controller.enqueue(
            encoder.encode(normalizeGitHubMcpSseLine(line, options)),
          );
          offset = newline + 1;
          newline = buffer.indexOf("\n", offset);
        }
        if (offset > 0) {
          buffer = buffer.slice(offset);
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer) {
          controller.enqueue(
            encoder.encode(normalizeGitHubMcpSseLine(buffer, options)),
          );
        }
      },
    }),
  );
}
