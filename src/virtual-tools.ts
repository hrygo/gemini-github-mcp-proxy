import {
  BATCH_GET_FILES_TOOL,
  COMMIT_AND_OPEN_PR_TOOL,
  DISPATCH_WORKFLOW_TOOL,
  GET_FAILED_CI_SUMMARY_TOOL,
  GET_ISSUE_FULL_CONTEXT_TOOL,
  GET_PR_FULL_CONTEXT_TOOL,
  LIST_BRANCHES_TOOL,
  LIST_DIRECTORY_TOOL,
  LIST_ISSUES_TOOL,
  LIST_PRS_TOOL,
  MANAGE_ISSUE_OR_PR_TOOL,
  REPO_OVERVIEW_TOOL,
  truncateToolOutputText,
} from "./mcp-normalize";
import {
  CORS_HEADERS,
  Env,
  isRecord,
  json,
  jsonRpcError,
  toolJsonResult,
} from "./types";

const MAX_LOG_BYTES = 256 * 1024;
const ALLOWED_LOG_REDIRECT_HOSTS = [
  "github.com",
  "githubusercontent.com",
  ".githubusercontent.com",
  ".blob.core.windows.net",
];
const PROTECTED_BRANCH_NAMES = new Set(["main", "master"]);

function encodePathSegments(raw: string): string {
  return raw
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function githubHeaders(
  pat: string,
  accept = "application/vnd.github+json",
): Record<string, string> {
  return {
    authorization: `Bearer ${pat}`,
    accept,
    "content-type": "application/json",
    "user-agent": "gemini-github-mcp-proxy",
  };
}

function repoApiBase(owner: string, repo: string): string {
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return undefined;
  }
  return value;
}

function isAllowedLogRedirectUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_LOG_REDIRECT_HOSTS.some((suffix) =>
      suffix.startsWith(".") ? host.endsWith(suffix) : host === suffix,
    );
  } catch {
    return false;
  }
}

async function readGitHubErrorDetail(res: Response): Promise<string> {
  const retryAfter = res.headers.get("retry-after");
  const rateRemaining = res.headers.get("x-ratelimit-remaining");
  const rateHint = retryAfter
    ? ` [retry-after=${retryAfter}s]`
    : rateRemaining === "0"
      ? " [rate-limit exhausted]"
      : "";
  const raw = await res.text().catch(() => "");
  if (!raw) return `HTTP ${res.status}${rateHint}`;
  try {
    const parsed = JSON.parse(raw) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return `HTTP ${res.status}: ${parsed.message.trim()}${rateHint}`;
    }
  } catch {
    // Non-JSON error body
  }
  return `HTTP ${res.status}: ${raw.slice(0, 200)}${rateHint}`;
}

async function readCappedResponseText(
  res: Response,
  maxBytes = MAX_LOG_BYTES,
): Promise<string> {
  if (!res.body) {
    const text = await res.text();
    if (text.length <= maxBytes) return text;
    return text.slice(-maxBytes);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      chunks.push(value);
      totalBytes += value.byteLength;
      while (chunks.length > 1 && totalBytes - chunks[0]!.byteLength >= maxBytes) {
        totalBytes -= chunks.shift()!.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const sliced = totalBytes > maxBytes ? combined.subarray(totalBytes - maxBytes) : combined;
  return new TextDecoder().decode(sliced);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}

function validateRepoRelativePath(rawPath: string): string | null {
  const cleaned = rawPath.trim().replace(/^\/+/, "");
  if (!cleaned) return null;
  const segments = cleaned.split("/");
  if (
    segments.some((s) => s === "" || s === "." || s === "..") ||
    segments[0] === ".git"
  ) {
    return null;
  }
  return cleaned;
}

async function handleBatchGetFiles(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  const rawPaths = Array.isArray(args.paths) ? args.paths : [];
  const paths = rawPaths
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().replace(/^\/+/, ""))
    .filter((item) => item !== "")
    .slice(0, 20);

  if (!owner || !repo || paths.length === 0) {
    return toolJsonResult(
      rpcId,
      "batch_get_file_contents requires non-empty owner, repo, and paths.",
      true,
      extraHeaders,
    );
  }

  const perFileBudget = Math.max(1_000, Math.floor(maxOutputChars / paths.length));
  const base = repoApiBase(owner, repo);
  const headers = {
    authorization: `Bearer ${env.GITHUB_PAT}`,
    accept: "application/vnd.github.raw+json",
    "user-agent": "gemini-github-mcp-proxy",
  };

  const results = await mapWithConcurrency(paths, 5, async (filePath) => {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const apiUrl = `${base}/contents/${encodePathSegments(filePath)}${query}`;
    try {
      const res = await fetch(apiUrl, { headers });
      if (!res.ok) {
        await res.body?.cancel();
        return `=== ${filePath} (HTTP ${res.status}) ===\n[Error fetching file: ${res.statusText || res.status}]`;
      }
      const text = await res.text();
      return `=== ${filePath} ===\n${truncateToolOutputText(text, perFileBudget)}`;
    } catch (error) {
      return `=== ${filePath} (FETCH ERROR) ===\n${error instanceof Error ? error.message : String(error)}`;
    }
  });

  return toolJsonResult(
    rpcId,
    truncateToolOutputText(results.join("\n\n"), maxOutputChars),
    false,
    extraHeaders,
  );
}

async function handleGetFailedCiSummary(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const branch = typeof args.branch === "string" ? args.branch.trim() : "";
  const hasRunId = args.run_id !== undefined && args.run_id !== null;
  const explicitRunId = parsePositiveInt(args.run_id);
  const tailLinesRaw =
    typeof args.tail_lines === "number" && Number.isInteger(args.tail_lines)
      ? args.tail_lines
      : 120;
  const tailLines = Math.max(20, Math.min(500, tailLinesRaw));

  if (!owner || !repo) {
    return toolJsonResult(
      rpcId,
      "get_failed_ci_summary requires non-empty owner and repo.",
      true,
      extraHeaders,
    );
  }
  if (hasRunId && explicitRunId === undefined) {
    return toolJsonResult(
      rpcId,
      "get_failed_ci_summary requires run_id to be a positive integer.",
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);

  try {
    let targetRun: Record<string, unknown> | undefined;
    if (explicitRunId !== undefined) {
      const runRes = await fetch(`${base}/actions/runs/${explicitRunId}`, {
        headers: ghHeaders,
      });
      if (!runRes.ok) {
        const err = await readGitHubErrorDetail(runRes);
        return toolJsonResult(
          rpcId,
          `Failed to fetch workflow run #${explicitRunId} (${err}).`,
          true,
          extraHeaders,
        );
      }
      targetRun = (await runRes.json()) as Record<string, unknown>;
    } else {
      const params = new URLSearchParams({ status: "failure", per_page: "5" });
      if (branch) params.set("branch", branch);
      const runsRes = await fetch(`${base}/actions/runs?${params.toString()}`, {
        headers: ghHeaders,
      });
      if (!runsRes.ok) {
        const err = await readGitHubErrorDetail(runsRes);
        return toolJsonResult(
          rpcId,
          `Failed to list workflow runs (${err}).`,
          true,
          extraHeaders,
        );
      }
      const runsData = (await runsRes.json()) as {
        workflow_runs?: Array<Record<string, unknown>>;
      };
      targetRun = runsData.workflow_runs?.[0];
    }

    if (!targetRun || typeof targetRun.id !== "number") {
      return toolJsonResult(
        rpcId,
        branch
          ? `No failed workflow runs found for ${owner}/${repo} on branch "${branch}".`
          : `No failed workflow runs found for ${owner}/${repo}.`,
        false,
        extraHeaders,
      );
    }

    const jobsRes = await fetch(
      `${base}/actions/runs/${targetRun.id}/jobs?per_page=30`,
      { headers: ghHeaders },
    );
    let jobsData: { jobs?: Array<Record<string, unknown>> } = { jobs: [] };
    if (jobsRes.ok) {
      jobsData = (await jobsRes.json()) as { jobs?: Array<Record<string, unknown>> };
    } else {
      await jobsRes.body?.cancel();
    }
    const failedJobs = (jobsData.jobs ?? [])
      .filter((job) => job.conclusion === "failure")
      .slice(0, 3);

    const jobSections = await Promise.all(
      failedJobs.map(async (job) => {
        const jobId = job.id;
        const jobName = String(job.name ?? jobId);
        const failedSteps = Array.isArray(job.steps)
          ? job.steps
              .filter(
                (step): step is Record<string, unknown> =>
                  isRecord(step) && step.conclusion === "failure",
              )
              .map((step) => String(step.name ?? "unknown"))
          : [];
        let logTail = "[Logs unavailable]";
        if (typeof jobId === "number") {
          const logRes = await fetch(`${base}/actions/jobs/${jobId}/logs`, {
            headers: ghHeaders,
            redirect: "manual",
          });
          if (
            logRes.status >= 300 &&
            logRes.status < 400 &&
            logRes.headers.has("location")
          ) {
            const redirectUrl = logRes.headers.get("location")!;
            await logRes.body?.cancel();
            if (!isAllowedLogRedirectUrl(redirectUrl)) {
              logTail = "[Blocked untrusted job log redirect URL]";
            } else {
              const signedRes = await fetch(redirectUrl, {
                headers: { "user-agent": "gemini-github-mcp-proxy" },
              });
              if (signedRes.ok) {
                const rawLog = await readCappedResponseText(signedRes);
                logTail = rawLog.split(/\r?\n/).slice(-tailLines).join("\n");
              } else {
                await signedRes.body?.cancel();
                logTail = `[Unable to fetch redirected job logs: HTTP ${signedRes.status}]`;
              }
            }
          } else if (logRes.ok) {
            const rawLog = await readCappedResponseText(logRes);
            logTail = rawLog.split(/\r?\n/).slice(-tailLines).join("\n");
          } else {
            await logRes.body?.cancel();
            logTail = `[Unable to fetch job logs: HTTP ${logRes.status}]`;
          }
        }
        return [
          `--- Failed Job: ${jobName} (id=${String(jobId)}) ---`,
          failedSteps.length > 0
            ? `Failed steps: ${failedSteps.join(", ")}`
            : "Failed steps: (not reported)",
          logTail,
        ].join("\n");
      }),
    );

    const summary = [
      `Workflow: ${String(targetRun.name ?? "CI")} (#${String(targetRun.run_number ?? targetRun.id)})`,
      `Branch: ${String(targetRun.head_branch ?? "unknown")} | Event: ${String(targetRun.event ?? "unknown")}`,
      `URL: ${String(targetRun.html_url ?? "")}`,
      "",
      ...(jobSections.length > 0
        ? jobSections
        : ["No failed jobs reported in this run."]),
    ].join("\n");

    return toolJsonResult(
      rpcId,
      truncateToolOutputText(summary, maxOutputChars),
      false,
      extraHeaders,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error summarizing failed CI run: ${error instanceof Error ? error.message : String(error)}`,
      true,
      extraHeaders,
    );
  }
}

async function handleListDirectory(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const rawPath = typeof args.path === "string" ? args.path.trim() : "";
  const path = rawPath.replace(/^\/+|\/+$/g, "");
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";

  if (!owner || !repo) {
    return toolJsonResult(
      rpcId,
      "list_directory requires owner and repo.",
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  const url = `${base}/contents/${path}${query}`;

  try {
    const res = await fetch(url, { headers: ghHeaders });
    if (res.status === 404) {
      await res.body?.cancel();
      return toolJsonResult(
        rpcId,
        `Path "${path || "/"}" not found in ${owner}/${repo}${ref ? ` at ${ref}` : ""}.`,
        true,
        extraHeaders,
      );
    }
    if (!res.ok) {
      const err = await readGitHubErrorDetail(res);
      return toolJsonResult(
        rpcId,
        `Failed to list ${path || "/"} in ${owner}/${repo} (${err}).`,
        true,
        extraHeaders,
      );
    }

    const data = await res.json();
    if (!Array.isArray(data)) {
      const entry = data as Record<string, unknown>;
      const output = [
        `${String(entry.path ?? path)} is a ${String(entry.type ?? "file")} (${String(entry.size ?? 0)} bytes)`,
        `URL: ${String(entry.html_url ?? "")}`,
      ].join(String.fromCharCode(10));
      return toolJsonResult(
        rpcId,
        truncateToolOutputText(output, maxOutputChars),
        false,
        extraHeaders,
      );
    }

    const entries = data as Array<Record<string, unknown>>;
    const dirs = entries.filter((entry) => entry.type === "dir");
    const files = entries.filter((entry) => entry.type !== "dir");
    const render = (entry: Record<string, unknown>, suffix: string) =>
      `- ${String(entry.name ?? "")}${suffix}`;
    const lines = [
      ...dirs.map((entry) => render(entry, "/")),
      ...files.map((entry) =>
        render(entry, ` (${String(entry.type ?? "file")}, ${String(entry.size ?? 0)} bytes)`),
      ),
    ];

    const output = [
      `${owner}/${repo}:${path || "/"}${ref ? `@${ref}` : ""} — ${dirs.length} dirs, ${files.length} files`,
      ...(lines.length > 0 ? lines : ["Empty directory."]),
      "",
      "Read files with batch_get_file_contents (owner, repo, paths).",
    ].join(String.fromCharCode(10));

    return toolJsonResult(
      rpcId,
      truncateToolOutputText(output, maxOutputChars),
      false,
      extraHeaders,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error listing ${path || "/"}: ${error instanceof Error ? error.message : String(error)}`,
      true,
      extraHeaders,
    );
  }
}

async function handleListBranches(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const limit = Math.min(parsePositiveInt(args.limit) ?? 30, 100);

  if (!owner || !repo) {
    return toolJsonResult(
      rpcId,
      "list_branches requires owner and repo.",
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);

  try {
    const res = await fetch(`${base}/branches?per_page=${limit}`, {
      headers: ghHeaders,
    });
    if (!res.ok) {
      const err = await readGitHubErrorDetail(res);
      return toolJsonResult(
        rpcId,
        `Failed to list branches for ${owner}/${repo} (${err}).`,
        true,
        extraHeaders,
      );
    }

    const branches = (await res.json()) as Array<Record<string, unknown>>;
    const lines = branches.map((branch) => {
      const commit = isRecord(branch.commit) ? branch.commit : {};
      const sha = String(commit.sha ?? "").slice(0, 7);
      const protectedFlag = branch.protected === true ? " [protected]" : "";
      return `- ${String(branch.name ?? "?")}${protectedFlag} @${sha}`;
    });

    const output = [
      `Branches in ${owner}/${repo} (${branches.length} shown)`,
      ...(lines.length > 0 ? lines : ["No branches found."]),
      "",
      "Use one as the base branch for commit_and_open_pr.",
    ].join(String.fromCharCode(10));

    return toolJsonResult(
      rpcId,
      truncateToolOutputText(output, maxOutputChars),
      false,
      extraHeaders,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error listing branches: ${error instanceof Error ? error.message : String(error)}`,
      true,
      extraHeaders,
    );
  }
}

async function handleListPrs(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const rawState = typeof args.state === "string" ? args.state.trim() : "open";
  const state = ["open", "closed", "all"].includes(rawState) ? rawState : "open";
  const rawSort = typeof args.sort === "string" ? args.sort.trim() : "updated";
  const sort = ["created", "updated", "popularity", "long-running"].includes(rawSort)
    ? rawSort
    : "updated";
  const limit = Math.min(parsePositiveInt(args.limit) ?? 20, 50);

  if (!owner || !repo) {
    return toolJsonResult(
      rpcId,
      "list_prs requires owner and repo.",
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);
  const query = new URLSearchParams({
    state,
    sort,
    direction: "desc",
    per_page: String(limit),
  });

  try {
    const res = await fetch(`${base}/pulls?${query.toString()}`, {
      headers: ghHeaders,
    });
    if (!res.ok) {
      const err = await readGitHubErrorDetail(res);
      return toolJsonResult(
        rpcId,
        `Failed to list pull requests for ${owner}/${repo} (${err}).`,
        true,
        extraHeaders,
      );
    }

    const pulls = (await res.json()) as Array<Record<string, unknown>>;
    const lines = pulls.map((pull) => {
      const number = String(pull.number ?? "?");
      const pullState = String(pull.state ?? "");
      const draft = pull.draft === true ? " draft" : "";
      const head = isRecord(pull.head) ? pull.head : {};
      const headRef = String(head.ref ?? "?");
      const headSha = String(head.sha ?? "").slice(0, 7);
      const author =
        isRecord(pull.user) && typeof pull.user.login === "string"
          ? pull.user.login
          : "unknown";
      const updated =
        typeof pull.updated_at === "string" ? pull.updated_at : "";
      return `#${number} (${pullState}${draft}) ${String(pull.title ?? "")} — @${author}, head ${headRef}${headSha ? `@${headSha}` : ""}, updated ${updated}`;
    });

    const output = [
      `Pull requests in ${owner}/${repo} (state=${state}, sort=${sort}, ${pulls.length} shown)`,
      ...(lines.length > 0 ? lines : ["No pull requests matched."]),
      "",
      "Read one with get_pr_full_context (owner, repo, pull_number).",
    ].join(String.fromCharCode(10));

    return toolJsonResult(
      rpcId,
      truncateToolOutputText(output, maxOutputChars),
      false,
      extraHeaders,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error listing pull requests: ${error instanceof Error ? error.message : String(error)}`,
      true,
      extraHeaders,
    );
  }
}

async function handleListIssues(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const rawState = typeof args.state === "string" ? args.state.trim() : "open";
  const state = ["open", "closed", "all"].includes(rawState) ? rawState : "open";
  const rawSort = typeof args.sort === "string" ? args.sort.trim() : "created";
  const sort = ["created", "updated", "comments"].includes(rawSort)
    ? rawSort
    : "created";
  const limit = Math.min(parsePositiveInt(args.limit) ?? 20, 50);
  const labels = typeof args.labels === "string" ? args.labels.trim() : "";

  if (!owner || !repo) {
    return toolJsonResult(
      rpcId,
      "list_issues requires owner and repo.",
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);
  const query = new URLSearchParams({
    state,
    sort,
    direction: "desc",
    per_page: String(limit),
  });
  if (labels) query.set("labels", labels);

  try {
    const res = await fetch(`${base}/issues?${query.toString()}`, {
      headers: ghHeaders,
    });
    if (!res.ok) {
      const err = await readGitHubErrorDetail(res);
      return toolJsonResult(
        rpcId,
        `Failed to list issues for ${owner}/${repo} (${err}).`,
        true,
        extraHeaders,
      );
    }

    const raw = (await res.json()) as Array<Record<string, unknown>>;
    const issues = raw.filter((item) => !isRecord(item.pull_request));
    const lines = issues.map((issue) => {
      const number = String(issue.number ?? "?");
      const issueState = String(issue.state ?? "");
      const labelsText = Array.isArray(issue.labels)
        ? issue.labels
            .map((label) =>
              isRecord(label) ? String(label.name ?? "") : String(label),
            )
            .filter(Boolean)
            .join(", ")
        : "";
      const author =
        isRecord(issue.user) && typeof issue.user.login === "string"
          ? issue.user.login
          : "unknown";
      const updated =
        typeof issue.updated_at === "string" ? issue.updated_at : "";
      const labelPart = labelsText ? ` [${labelsText}]` : "";
      return `#${number} (${issueState})${labelPart} ${String(issue.title ?? "")} — @${author}, ${String(issue.comments ?? 0)} comments, updated ${updated}`;
    });

    const output = [
      `Issues in ${owner}/${repo} (state=${state}${labels ? `, labels=${labels}` : ""}, sort=${sort}, ${issues.length} shown)`,
      ...(lines.length > 0 ? lines : ["No issues matched."]),
      "",
      "Read one with get_issue_full_context (owner, repo, issue_number).",
    ].join(String.fromCharCode(10));

    return toolJsonResult(
      rpcId,
      truncateToolOutputText(output, maxOutputChars),
      false,
      extraHeaders,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error listing issues: ${error instanceof Error ? error.message : String(error)}`,
      true,
      extraHeaders,
    );
  }
}

function formatIssueContext(
  issue: Record<string, unknown>,
  comments: Array<Record<string, unknown>>,
  issueNumber: number,
  note?: string,
): string {
  const labels = Array.isArray(issue.labels)
    ? issue.labels
        .map((label) => (isRecord(label) ? String(label.name ?? "") : String(label)))
        .filter(Boolean)
        .join(", ")
    : "";
  const assignees = Array.isArray(issue.assignees)
    ? issue.assignees
        .map((user) => (isRecord(user) ? String(user.login ?? "") : ""))
        .filter(Boolean)
        .join(", ")
    : "";
  const author =
    isRecord(issue.user) && typeof issue.user.login === "string"
      ? issue.user.login
      : "unknown";
  const body =
    typeof issue.body === "string" && issue.body.trim() ? issue.body : "(no body)";
  const commentsSection =
    comments.length > 0
      ? comments
          .map((comment) => {
            const login =
              isRecord(comment.user) && typeof comment.user.login === "string"
                ? comment.user.login
                : "unknown";
            const created =
              typeof comment.created_at === "string" ? comment.created_at : "";
            const text = String(comment.body ?? "").trim() || "(empty)";
            return `- @${login}${created ? ` (${created})` : ""}: ${text}`;
          })
          .join(String.fromCharCode(10, 10))
      : "No comments.";

  return [
    ...(note ? [note, ""] : []),
    `Issue #${issueNumber}: ${String(issue.title ?? "")}`,
    `State: ${String(issue.state ?? "")}`,
    `Author: @${author} | Labels: ${labels || "none"} | Assignees: ${assignees || "none"}`,
    `Comments: ${String(issue.comments ?? comments.length)} | Created: ${String(issue.created_at ?? "")} | Updated: ${String(issue.updated_at ?? "")}`,
    `URL: ${String(issue.html_url ?? "")}`,
    "",
    "## Body",
    String(body),
    "",
    `## Comments (${comments.length} shown)`,
    commentsSection,
  ].join(String.fromCharCode(10));
}

async function handleGetIssueFullContext(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const issueNumber = parsePositiveInt(args.issue_number);
  const maxComments = Math.min(parsePositiveInt(args.max_comments) ?? 30, 50);

  if (!owner || !repo || issueNumber === undefined) {
    return toolJsonResult(
      rpcId,
      "get_issue_full_context requires owner, repo, and positive integer issue_number.",
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);

  try {
    const [issueRes, commentsRes] = await Promise.all([
      fetch(`${base}/issues/${issueNumber}`, { headers: ghHeaders }),
      fetch(`${base}/issues/${issueNumber}/comments?per_page=${maxComments}`, {
        headers: ghHeaders,
      }),
    ]);

    if (!issueRes.ok) {
      const err = await readGitHubErrorDetail(issueRes);
      await commentsRes.body?.cancel();
      return toolJsonResult(
        rpcId,
        `Failed to fetch Issue #${issueNumber} (${err}). If #${issueNumber} is a Pull Request, call get_pr_full_context instead.`,
        true,
        extraHeaders,
      );
    }

    const issue = (await issueRes.json()) as Record<string, unknown>;
    let comments: Array<Record<string, unknown>> = [];
    if (commentsRes.ok) {
      comments = (await commentsRes.json()) as Array<Record<string, unknown>>;
    } else {
      await commentsRes.body?.cancel();
    }

    const isPullRequest = isRecord(issue.pull_request);
    const note = isPullRequest
      ? `Note: #${issueNumber} is a Pull Request; prefer get_pr_full_context for files and checks.`
      : undefined;
    return toolJsonResult(
      rpcId,
      truncateToolOutputText(
        formatIssueContext(issue, comments, issueNumber, note),
        maxOutputChars,
      ),
      false,
      extraHeaders,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error fetching Issue #${issueNumber}: ${error instanceof Error ? error.message : String(error)}`,
      true,
      extraHeaders,
    );
  }
}

async function handleGetPrFullContext(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const pullNumber = parsePositiveInt(args.pull_number);

  if (!owner || !repo || pullNumber === undefined) {
    return toolJsonResult(
      rpcId,
      "get_pr_full_context requires owner, repo, and positive integer pull_number.",
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);

  try {
    const [prRes, filesRes, commentsRes, reviewsRes] = await Promise.all([
      fetch(`${base}/pulls/${pullNumber}`, { headers: ghHeaders }),
      fetch(`${base}/pulls/${pullNumber}/files?per_page=30`, { headers: ghHeaders }),
      fetch(`${base}/issues/${pullNumber}/comments?per_page=15`, { headers: ghHeaders }),
      fetch(`${base}/pulls/${pullNumber}/reviews?per_page=20`, { headers: ghHeaders }),
    ]);

    if (!prRes.ok) {
      const err = await readGitHubErrorDetail(prRes);
      await Promise.all([
        filesRes.body?.cancel(),
        commentsRes.body?.cancel(),
        reviewsRes.body?.cancel(),
      ]);
      if (prRes.status === 404) {
        // The caller may simply have the wrong number: answer with issue
        // context instead of a dead end, and say which resource it is.
        const issueRes = await fetch(`${base}/issues/${pullNumber}`, {
          headers: ghHeaders,
        });
        if (issueRes.ok) {
          const issue = (await issueRes.json()) as Record<string, unknown>;
          if (!isRecord(issue.pull_request)) {
            const issueCommentsRes = await fetch(
              `${base}/issues/${pullNumber}/comments?per_page=15`,
              { headers: ghHeaders },
            );
            let issueComments: Array<Record<string, unknown>> = [];
            if (issueCommentsRes.ok) {
              issueComments =
                (await issueCommentsRes.json()) as Array<Record<string, unknown>>;
            } else {
              await issueCommentsRes.body?.cancel();
            }
            return toolJsonResult(
              rpcId,
              truncateToolOutputText(
                formatIssueContext(
                  issue,
                  issueComments,
                  pullNumber,
                  `Note: #${pullNumber} is a plain Issue, not a Pull Request; returning Issue context.`,
                ),
                maxOutputChars,
              ),
              false,
              extraHeaders,
            );
          }
        } else {
          await issueRes.body?.cancel();
        }
      }
      return toolJsonResult(
        rpcId,
        `Failed to fetch PR #${pullNumber} (${err}). If #${pullNumber} is a plain issue, call get_issue_full_context instead.`,
        true,
        extraHeaders,
      );
    }

    const pr = (await prRes.json()) as Record<string, unknown>;
    let files: Array<Record<string, unknown>> = [];
    if (filesRes.ok) {
      files = (await filesRes.json()) as Array<Record<string, unknown>>;
    } else {
      await filesRes.body?.cancel();
    }

    let comments: Array<Record<string, unknown>> = [];
    if (commentsRes.ok) {
      comments = (await commentsRes.json()) as Array<Record<string, unknown>>;
    } else {
      await commentsRes.body?.cancel();
    }

    // Review submissions (approve / request changes / comment) carry the
    // blocking findings; they come from a different endpoint than comments.
    let reviews: Array<Record<string, unknown>> = [];
    if (reviewsRes.ok) {
      reviews = (await reviewsRes.json()) as Array<Record<string, unknown>>;
    } else {
      await reviewsRes.body?.cancel();
    }
    const reviewBodies = reviews.filter(
      (review) => String(review.body ?? "").trim().length > 0,
    );

    const headSha =
      isRecord(pr.head) && typeof pr.head.sha === "string" ? pr.head.sha : "";
    let checksSummary = "Checks: (unavailable)";
    if (headSha) {
      const checksRes = await fetch(
        `${base}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=20`,
        { headers: ghHeaders },
      );
      if (checksRes.ok) {
        const checksData = (await checksRes.json()) as {
          check_runs?: Array<Record<string, unknown>>;
        };
        const runs = checksData.check_runs ?? [];
        checksSummary =
          runs.length > 0
            ? runs
                .map(
                  (run) =>
                    `- ${String(run.name ?? "check")}: ${String(run.status ?? "")}${run.conclusion ? ` (${String(run.conclusion)})` : ""}`,
                )
                .join("\n")
            : "Checks: none";
      } else {
        await checksRes.body?.cancel();
      }
    }

    const filesSection = files
      .map((file) => {
        const patch =
          typeof file.patch === "string"
            ? truncateToolOutputText(file.patch, 1500)
            : "(binary or patch omitted)";
        return `### ${String(file.filename ?? "")} [${String(file.status ?? "")}, +${String(file.additions ?? 0)}/-${String(file.deletions ?? 0)}]\n${patch}`;
      })
      .join("\n\n");

    const commentsSection =
      comments.length > 0
        ? comments
            .map((c) => {
              const author =
                isRecord(c.user) && typeof c.user.login === "string"
                  ? c.user.login
                  : "unknown";
              return `- @${author}: ${truncateToolOutputText(String(c.body ?? ""), 600)}`;
            })
            .join("\n")
        : "No comments.";

    const output = [
      `PR #${pullNumber}: ${String(pr.title ?? "")}`,
      `State: ${String(pr.state ?? "")} | Draft: ${String(Boolean(pr.draft))} | Mergeable: ${String(pr.mergeable ?? "unknown")}`,
      `Head: ${isRecord(pr.head) ? String(pr.head.ref ?? "") : ""} -> Base: ${isRecord(pr.base) ? String(pr.base.ref ?? "") : ""}`,
      `URL: ${String(pr.html_url ?? "")}`,
      "",
      "## Description",
      String(pr.body ?? "(empty)"),
      "",
      "## Check Runs",
      checksSummary,
      "",
      `## Changed Files (${files.length})`,
      filesSection || "(none)",
      "",
      `## Recent Comments (${comments.length})`,
      commentsSection,
      "",
      `## Reviews (${reviewBodies.length})`,
      reviewBodies.length > 0
        ? reviewBodies
            .map((review) => {
              const author =
                isRecord(review.user) && typeof review.user.login === "string"
                  ? review.user.login
                  : "unknown";
              return `- @${author} [${String(review.state ?? "COMMENTED")}]: ${truncateToolOutputText(String(review.body ?? ""), 600)}`;
            })
            .join("\n")
        : "No review submissions.",
    ].join("\n");

    return toolJsonResult(
      rpcId,
      truncateToolOutputText(output, maxOutputChars),
      false,
      extraHeaders,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error fetching PR context: ${error instanceof Error ? error.message : String(error)}`,
      true,
      extraHeaders,
    );
  }
}

async function handleRepoOverview(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";

  if (!owner || !repo) {
    return toolJsonResult(
      rpcId,
      "repo_overview requires non-empty owner and repo.",
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);

  try {
    const [repoRes, rootRes, commitsRes] = await Promise.all([
      fetch(base, { headers: ghHeaders }),
      fetch(`${base}/contents/`, { headers: ghHeaders }),
      fetch(`${base}/commits?per_page=5`, { headers: ghHeaders }),
    ]);

    if (!repoRes.ok) {
      const err = await readGitHubErrorDetail(repoRes);
      await Promise.all([rootRes.body?.cancel(), commitsRes.body?.cancel()]);
      return toolJsonResult(
        rpcId,
        `Failed to fetch repository ${owner}/${repo} (${err}).`,
        true,
        extraHeaders,
      );
    }

    const repoData = (await repoRes.json()) as Record<string, unknown>;
    let rootItems: Array<Record<string, unknown>> = [];
    if (rootRes.ok) {
      rootItems = (await rootRes.json()) as Array<Record<string, unknown>>;
    } else {
      await rootRes.body?.cancel();
    }
    let commits: Array<Record<string, unknown>> = [];
    if (commitsRes.ok) {
      commits = (await commitsRes.json()) as Array<Record<string, unknown>>;
    } else {
      await commitsRes.body?.cancel();
    }

    const rootList = Array.isArray(rootItems)
      ? rootItems
          .map(
            (item) =>
              `- ${String(item.name ?? "")}${item.type === "dir" ? "/" : ""}`,
          )
          .join("\n")
      : "(unavailable)";

    const commitsList = Array.isArray(commits)
      ? commits
          .map((c) => {
            const sha = String(c.sha ?? "").slice(0, 7);
            const msg =
              isRecord(c.commit) && typeof c.commit.message === "string"
                ? c.commit.message.split(/\r?\n/)[0]
                : "";
            return `- ${sha} ${msg}`;
          })
          .join("\n")
      : "(unavailable)";

    const output = [
      `Repository: ${String(repoData.full_name ?? `${owner}/${repo}`)}`,
      `Default branch: ${String(repoData.default_branch ?? "main")} | Private: ${String(Boolean(repoData.private))} | Open issues: ${String(repoData.open_issues_count ?? 0)}`,
      `Description: ${String(repoData.description ?? "(none)")}`,
      `URL: ${String(repoData.html_url ?? "")}`,
      "",
      "## Root Contents",
      rootList,
      "",
      "## Latest Commits",
      commitsList,
    ].join("\n");

    return toolJsonResult(
      rpcId,
      truncateToolOutputText(output, maxOutputChars),
      false,
      extraHeaders,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error fetching repo overview: ${error instanceof Error ? error.message : String(error)}`,
      true,
      extraHeaders,
    );
  }
}

async function handleCommitAndOpenPr(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const branch = typeof args.branch === "string" ? args.branch.trim() : "";
  const explicitBase = typeof args.base === "string" ? args.base.trim() : "";
  const commitMessage =
    typeof args.commit_message === "string" ? args.commit_message.trim() : "";
  const title = typeof args.title === "string" ? args.title.trim() : "";
  const body = typeof args.body === "string" ? args.body : "";
  const draft = typeof args.draft === "boolean" ? args.draft : true;
  const rawFiles = Array.isArray(args.files) ? args.files : [];

  const seenPaths = new Set<string>();
  const parsedFiles: Array<{
    path: string;
    content?: string;
    delete: boolean;
    executable: boolean;
  }> = [];
  for (const item of rawFiles.slice(0, 30)) {
    if (!isRecord(item)) continue;
    const validPath =
      typeof item.path === "string" ? validateRepoRelativePath(item.path) : null;
    const isDelete = item.delete === true;
    const executable = item.executable === true;
    const content = typeof item.content === "string" ? item.content : undefined;
    if (!validPath || (!isDelete && content === undefined)) {
      return toolJsonResult(
        rpcId,
        "Each entry in files must have a valid relative path (no '..', leading '/', or '.git') and either content (string) or delete=true.",
        true,
        extraHeaders,
      );
    }
    if (seenPaths.has(validPath)) {
      return toolJsonResult(
        rpcId,
        `Duplicate file path "${validPath}" in files array.`,
        true,
        extraHeaders,
      );
    }
    seenPaths.add(validPath);
    parsedFiles.push({ path: validPath, content, delete: isDelete, executable });
  }

  if (!owner || !repo || !branch || !commitMessage || !title || parsedFiles.length === 0) {
    return toolJsonResult(
      rpcId,
      "commit_and_open_pr requires non-empty owner, repo, branch, commit_message, title, and files (1..30).",
      true,
      extraHeaders,
    );
  }

  if (PROTECTED_BRANCH_NAMES.has(branch) || (explicitBase && branch === explicitBase)) {
    return toolJsonResult(
      rpcId,
      `Refusing to commit directly to protected/base branch "${branch}". Specify a distinct feature/fix branch.`,
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);

  try {
    let baseBranch = explicitBase;
    if (!baseBranch) {
      const repoRes = await fetch(base, { headers: ghHeaders });
      if (!repoRes.ok) {
        const err = await readGitHubErrorDetail(repoRes);
        return toolJsonResult(
          rpcId,
          `Failed to resolve default_branch for ${owner}/${repo} (${err}).`,
          true,
          extraHeaders,
        );
      }
      const repoData = (await repoRes.json()) as { default_branch?: string };
      baseBranch = repoData.default_branch?.trim() || "main";
    }

    if (branch === baseBranch) {
      return toolJsonResult(
        rpcId,
        `Refusing to open PR from base branch "${baseBranch}" onto itself. Specify a distinct feature/fix branch name.`,
        true,
        extraHeaders,
      );
    }

    const encodedBranch = encodePathSegments(branch);
    let parentCommitSha = "";
    let branchExisted = false;

    const headRefRes = await fetch(`${base}/git/ref/heads/${encodedBranch}`, {
      headers: ghHeaders,
    });
    if (headRefRes.ok) {
      const headRef = (await headRefRes.json()) as { object?: { sha?: string } };
      parentCommitSha = headRef.object?.sha ?? "";
      branchExisted = true;
    } else if (headRefRes.status === 404) {
      await headRefRes.body?.cancel();
      const baseRefRes = await fetch(
        `${base}/git/ref/heads/${encodePathSegments(baseBranch)}`,
        { headers: ghHeaders },
      );
      if (!baseRefRes.ok) {
        const err = await readGitHubErrorDetail(baseRefRes);
        return toolJsonResult(
          rpcId,
          `Failed to read base branch "${baseBranch}" ref (${err}). Ensure GITHUB_PAT has Contents: Read and write.`,
          true,
          extraHeaders,
        );
      }
      const baseRef = (await baseRefRes.json()) as { object?: { sha?: string } };
      parentCommitSha = baseRef.object?.sha ?? "";
    } else {
      const err = await readGitHubErrorDetail(headRefRes);
      return toolJsonResult(
        rpcId,
        `Failed to inspect branch "${branch}" (${err}). Ensure GITHUB_PAT has Contents: Read and write.`,
        true,
        extraHeaders,
      );
    }

    if (!parentCommitSha) {
      return toolJsonResult(
        rpcId,
        "Could not resolve parent commit SHA.",
        true,
        extraHeaders,
      );
    }

    const commitRes = await fetch(
      `${base}/git/commits/${encodeURIComponent(parentCommitSha)}`,
      { headers: ghHeaders },
    );
    if (!commitRes.ok) {
      const err = await readGitHubErrorDetail(commitRes);
      return toolJsonResult(
        rpcId,
        `Failed to read parent commit (${err}).`,
        true,
        extraHeaders,
      );
    }
    const parentCommit = (await commitRes.json()) as { tree?: { sha?: string } };
    const baseTreeSha = parentCommit.tree?.sha ?? "";
    if (!baseTreeSha) {
      return toolJsonResult(
        rpcId,
        "Could not resolve base tree SHA.",
        true,
        extraHeaders,
      );
    }

    const treeEntries = parsedFiles.map((file) =>
      file.delete
        ? { path: file.path, mode: "100644", type: "blob", sha: null }
        : {
            path: file.path,
            mode: file.executable ? "100755" : "100644",
            type: "blob",
            content: file.content,
          },
    );
    const treeRes = await fetch(`${base}/git/trees`, {
      method: "POST",
      headers: ghHeaders,
      body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
    });
    if (!treeRes.ok) {
      const err = await readGitHubErrorDetail(treeRes);
      return toolJsonResult(
        rpcId,
        `Failed to create Git tree (${err}). Ensure GITHUB_PAT has Contents: Read and write.`,
        true,
        extraHeaders,
      );
    }
    const newTree = (await treeRes.json()) as { sha?: string };
    const newTreeSha = newTree.sha ?? "";

    const newCommitRes = await fetch(`${base}/git/commits`, {
      method: "POST",
      headers: ghHeaders,
      body: JSON.stringify({
        message: commitMessage,
        tree: newTreeSha,
        parents: [parentCommitSha],
      }),
    });
    if (!newCommitRes.ok) {
      const err = await readGitHubErrorDetail(newCommitRes);
      return toolJsonResult(
        rpcId,
        `Failed to create commit (${err}). Ensure GITHUB_PAT has Contents: Read and write.`,
        true,
        extraHeaders,
      );
    }
    const newCommit = (await newCommitRes.json()) as { sha?: string };
    const newCommitSha = newCommit.sha ?? "";

    const refRes = branchExisted
      ? await fetch(`${base}/git/refs/heads/${encodedBranch}`, {
          method: "PATCH",
          headers: ghHeaders,
          body: JSON.stringify({ sha: newCommitSha, force: false }),
        })
      : await fetch(`${base}/git/refs`, {
          method: "POST",
          headers: ghHeaders,
          body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: newCommitSha }),
        });
    if (!refRes.ok) {
      const err = await readGitHubErrorDetail(refRes);
      return toolJsonResult(
        rpcId,
        `Failed to ${branchExisted ? "update" : "create"} branch "${branch}" (${err}). Ensure GITHUB_PAT has Contents: Read and write.`,
        true,
        extraHeaders,
      );
    }
    await refRes.body?.cancel();

    const existingPrQuery = new URLSearchParams({
      state: "open",
      head: `${owner}:${branch}`,
      base: baseBranch,
      per_page: "1",
    });
    const listPrRes = await fetch(`${base}/pulls?${existingPrQuery.toString()}`, {
      headers: ghHeaders,
    });
    let existingPr: Record<string, unknown> | undefined;
    let listPrError = "";
    if (listPrRes.ok) {
      const listData = (await listPrRes.json()) as Array<Record<string, unknown>>;
      existingPr = Array.isArray(listData) ? listData[0] : undefined;
    } else {
      listPrError = await readGitHubErrorDetail(listPrRes);
    }

    if (existingPr && typeof existingPr.number === "number") {
      const summary = [
        `Status: updated_existing_pr`,
        `PR: #${existingPr.number} (${String(existingPr.html_url ?? "")})`,
        `Branch: ${branch} -> ${baseBranch}`,
        `Commit: ${newCommitSha}`,
        `Files committed: ${parsedFiles.map((f) => `${f.delete ? "[deleted] " : ""}${f.path}`).join(", ")}`,
      ].join("\n");
      return toolJsonResult(
        rpcId,
        truncateToolOutputText(summary, maxOutputChars),
        false,
        extraHeaders,
      );
    }

    const createPrRes = await fetch(`${base}/pulls`, {
      method: "POST",
      headers: ghHeaders,
      body: JSON.stringify({
        title,
        head: branch,
        base: baseBranch,
        body,
        draft,
      }),
    });
    if (!createPrRes.ok) {
      const err = await readGitHubErrorDetail(createPrRes);
      const listNote = listPrError ? ` (list PRs also failed: ${listPrError})` : "";
      return toolJsonResult(
        rpcId,
        `Committed ${newCommitSha} to "${branch}", but failed to open PR (${err})${listNote}. Ensure GITHUB_PAT has Pull requests: Read and write.`,
        true,
        extraHeaders,
      );
    }
    const createdPr = (await createPrRes.json()) as Record<string, unknown>;
    const summary = [
      `Status: created_pr`,
      `PR: #${String(createdPr.number ?? "")} (${String(createdPr.html_url ?? "")})`,
      `Draft: ${String(Boolean(createdPr.draft))}`,
      `Branch: ${branch} -> ${baseBranch}`,
      `Commit: ${newCommitSha}`,
      `Files committed: ${parsedFiles.map((f) => `${f.delete ? "[deleted] " : ""}${f.path}`).join(", ")}`,
    ].join("\n");
    return toolJsonResult(
      rpcId,
      truncateToolOutputText(summary, maxOutputChars),
      false,
      extraHeaders,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error in commit_and_open_pr: ${error instanceof Error ? error.message : String(error)}`,
      true,
      extraHeaders,
    );
  }
}

async function handleManageIssueOrPr(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  maxOutputChars: number,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const hasNumberArg = args.number !== undefined && args.number !== null;
  const explicitNumber = parsePositiveInt(args.number);
  const hasTitle = args.title !== undefined && args.title !== null;
  const title = typeof args.title === "string" ? args.title.trim() : undefined;
  const body = typeof args.body === "string" ? args.body : undefined;
  const hasState = args.state !== undefined && args.state !== null;
  const state =
    args.state === "open" || args.state === "closed" ? args.state : undefined;
  const labels = Array.isArray(args.labels)
    ? args.labels
        .filter((l): l is string => typeof l === "string")
        .map((l) => l.trim())
        .filter((l) => l !== "")
    : undefined;
  const comment =
    typeof args.comment === "string" && args.comment.trim() !== ""
      ? args.comment
      : undefined;
  const hasReviewEvent =
    args.review_event !== undefined && args.review_event !== null;
  const reviewEvent =
    args.review_event === "APPROVE" ||
    args.review_event === "REQUEST_CHANGES" ||
    args.review_event === "COMMENT"
      ? args.review_event
      : undefined;
  const reviewBody =
    typeof args.review_body === "string" ? args.review_body : undefined;
  const hasMergeMethod =
    args.merge_method !== undefined && args.merge_method !== null;
  const mergeMethod =
    args.merge_method === "merge" ||
    args.merge_method === "squash" ||
    args.merge_method === "rebase"
      ? args.merge_method
      : undefined;
  const expectedHeadSha =
    typeof args.expected_head_sha === "string" && args.expected_head_sha.trim()
      ? args.expected_head_sha.trim()
      : undefined;

  if (!owner || !repo) {
    return toolJsonResult(
      rpcId,
      "manage_issue_or_pr requires non-empty owner and repo.",
      true,
      extraHeaders,
    );
  }
  if (hasNumberArg && explicitNumber === undefined) {
    return toolJsonResult(
      rpcId,
      "manage_issue_or_pr requires number to be a positive integer.",
      true,
      extraHeaders,
    );
  }
  if (hasTitle && !title) {
    return toolJsonResult(
      rpcId,
      "manage_issue_or_pr requires title to be a non-empty string.",
      true,
      extraHeaders,
    );
  }
  if (hasState && !state) {
    return toolJsonResult(
      rpcId,
      'manage_issue_or_pr state must be "open" or "closed".',
      true,
      extraHeaders,
    );
  }
  if (hasReviewEvent && !reviewEvent) {
    return toolJsonResult(
      rpcId,
      'manage_issue_or_pr review_event must be "APPROVE", "REQUEST_CHANGES", or "COMMENT".',
      true,
      extraHeaders,
    );
  }
  if (hasMergeMethod && !mergeMethod) {
    return toolJsonResult(
      rpcId,
      'manage_issue_or_pr merge_method must be "merge", "squash", or "rebase".',
      true,
      extraHeaders,
    );
  }
  if (explicitNumber === undefined && (reviewEvent || mergeMethod)) {
    return toolJsonResult(
      rpcId,
      "review_event and merge_method require an existing PR number.",
      true,
      extraHeaders,
    );
  }
  if (explicitNumber === undefined && !title) {
    return toolJsonResult(
      rpcId,
      "manage_issue_or_pr requires either number (to update/comment/review/merge) or title (to create a new Issue).",
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);
  const actions: string[] = [];

  const fail = (detail: string): Response => {
    const completedSuffix =
      actions.length > 0
        ? `\n\nCompleted before failure:\n${actions.join("\n")}`
        : "";
    return toolJsonResult(
      rpcId,
      truncateToolOutputText(`${detail}${completedSuffix}`, maxOutputChars),
      true,
      extraHeaders,
    );
  };

  try {
    let targetNumber = explicitNumber;

    if (targetNumber === undefined) {
      const createRes = await fetch(`${base}/issues`, {
        method: "POST",
        headers: ghHeaders,
        body: JSON.stringify({
          title,
          ...(body !== undefined ? { body } : {}),
          ...(labels && labels.length > 0 ? { labels } : {}),
        }),
      });
      if (!createRes.ok) {
        return fail(`Failed to create Issue (${await readGitHubErrorDetail(createRes)}).`);
      }
      const created = (await createRes.json()) as Record<string, unknown>;
      targetNumber = typeof created.number === "number" ? created.number : undefined;
      const htmlUrl = String(created.html_url ?? "");
      actions.push(
        `Created Issue #${String(targetNumber ?? "")}${htmlUrl ? ` (${htmlUrl})` : ""}`,
      );
    } else {
      if (title !== undefined || body !== undefined || state !== undefined) {
        const patchRes = await fetch(`${base}/issues/${targetNumber}`, {
          method: "PATCH",
          headers: ghHeaders,
          body: JSON.stringify({
            ...(title !== undefined ? { title } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(state !== undefined ? { state } : {}),
          }),
        });
        if (!patchRes.ok) {
          return fail(
            `Failed to update #${targetNumber} (${await readGitHubErrorDetail(patchRes)}).`,
          );
        }
        const updated = (await patchRes.json()) as Record<string, unknown>;
        const htmlUrl = String(updated.html_url ?? "");
        actions.push(
          `Updated #${targetNumber}${htmlUrl ? ` (${htmlUrl})` : ""}`,
        );
      }

      if (labels && labels.length > 0) {
        const labelsRes = await fetch(`${base}/issues/${targetNumber}/labels`, {
          method: "POST",
          headers: ghHeaders,
          body: JSON.stringify({ labels }),
        });
        if (!labelsRes.ok) {
          return fail(
            `Failed to add labels to #${targetNumber} (${await readGitHubErrorDetail(labelsRes)}).`,
          );
        }
        await labelsRes.body?.cancel();
        actions.push(`Added labels [${labels.join(", ")}] to #${targetNumber}`);
      }
    }

    if (comment && targetNumber !== undefined) {
      const commentRes = await fetch(`${base}/issues/${targetNumber}/comments`, {
        method: "POST",
        headers: ghHeaders,
        body: JSON.stringify({ body: comment }),
      });
      if (!commentRes.ok) {
        return fail(
          `Failed to post comment on #${targetNumber} (${await readGitHubErrorDetail(commentRes)}).`,
        );
      }
      await commentRes.body?.cancel();
      actions.push(`Posted comment on #${targetNumber}`);
    }

    if (reviewEvent && targetNumber !== undefined) {
      const reviewRes = await fetch(`${base}/pulls/${targetNumber}/reviews`, {
        method: "POST",
        headers: ghHeaders,
        body: JSON.stringify({
          event: reviewEvent,
          ...(reviewBody !== undefined ? { body: reviewBody } : {}),
        }),
      });
      if (!reviewRes.ok) {
        return fail(
          `Failed to submit PR review on #${targetNumber} (${await readGitHubErrorDetail(reviewRes)}).`,
        );
      }
      await reviewRes.body?.cancel();
      actions.push(`Submitted PR review (${reviewEvent}) on #${targetNumber}`);
    }

    if (mergeMethod && targetNumber !== undefined) {
      const mergeRes = await fetch(`${base}/pulls/${targetNumber}/merge`, {
        method: "PUT",
        headers: ghHeaders,
        body: JSON.stringify({
          merge_method: mergeMethod,
          ...(expectedHeadSha ? { sha: expectedHeadSha } : {}),
        }),
      });
      if (!mergeRes.ok) {
        return fail(
          `Failed to merge PR #${targetNumber} (${await readGitHubErrorDetail(mergeRes)}).`,
        );
      }
      await mergeRes.body?.cancel();
      actions.push(`Merged PR #${targetNumber} via ${mergeMethod}`);
    }

    if (actions.length === 0) {
      return toolJsonResult(
        rpcId,
        "No operation specified. Provide title, body, state, labels, comment, review_event, or merge_method.",
        true,
        extraHeaders,
      );
    }

    return toolJsonResult(
      rpcId,
      truncateToolOutputText(actions.join("\n"), maxOutputChars),
      false,
      extraHeaders,
    );
  } catch (error) {
    return fail(
      `Error in manage_issue_or_pr: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function handleDispatchWorkflow(
  env: Env,
  rpcId: string | number | null | undefined,
  args: Record<string, unknown>,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const owner = typeof args.owner === "string" ? args.owner.trim() : "";
  const repo = typeof args.repo === "string" ? args.repo.trim() : "";
  const hasWorkflowId =
    args.workflow_id !== undefined && args.workflow_id !== null;
  const workflowId =
    typeof args.workflow_id === "string"
      ? args.workflow_id.trim()
      : parsePositiveInt(args.workflow_id) !== undefined
        ? String(args.workflow_id)
        : "";
  const explicitRef =
    typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : "";
  const inputs = isRecord(args.inputs) ? args.inputs : undefined;
  const hasRerunArg =
    args.rerun_run_id !== undefined && args.rerun_run_id !== null;
  const rerunRunId = parsePositiveInt(args.rerun_run_id);

  if (hasRerunArg && rerunRunId === undefined) {
    return toolJsonResult(
      rpcId,
      "dispatch_workflow requires rerun_run_id to be a positive integer.",
      true,
      extraHeaders,
    );
  }
  if (hasWorkflowId && !workflowId) {
    return toolJsonResult(
      rpcId,
      "dispatch_workflow requires workflow_id to be a non-empty string or positive integer.",
      true,
      extraHeaders,
    );
  }
  if (workflowId && rerunRunId !== undefined) {
    return toolJsonResult(
      rpcId,
      "dispatch_workflow accepts either workflow_id or rerun_run_id, not both.",
      true,
      extraHeaders,
    );
  }
  if (!owner || !repo || (!workflowId && rerunRunId === undefined)) {
    return toolJsonResult(
      rpcId,
      "dispatch_workflow requires owner, repo, and either workflow_id or rerun_run_id.",
      true,
      extraHeaders,
    );
  }

  const ghHeaders = githubHeaders(env.GITHUB_PAT);
  const base = repoApiBase(owner, repo);

  try {
    if (rerunRunId !== undefined) {
      const rerunRes = await fetch(
        `${base}/actions/runs/${rerunRunId}/rerun-failed-jobs`,
        { method: "POST", headers: ghHeaders },
      );
      if (!rerunRes.ok) {
        const err = await readGitHubErrorDetail(rerunRes);
        return toolJsonResult(
          rpcId,
          `Failed to rerun failed jobs for run #${rerunRunId} (${err}). Ensure GITHUB_PAT has Actions: Read and write.`,
          true,
          extraHeaders,
        );
      }
      await rerunRes.body?.cancel();
      return toolJsonResult(
        rpcId,
        `Triggered rerun of failed jobs for workflow run #${rerunRunId} in ${owner}/${repo}.`,
        false,
        extraHeaders,
      );
    }

    let ref = explicitRef;
    if (!ref) {
      const repoRes = await fetch(base, { headers: ghHeaders });
      if (!repoRes.ok) {
        const err = await readGitHubErrorDetail(repoRes);
        return toolJsonResult(
          rpcId,
          `Failed to resolve default_branch for ${owner}/${repo} (${err}).`,
          true,
          extraHeaders,
        );
      }
      const repoData = (await repoRes.json()) as { default_branch?: string };
      ref = repoData.default_branch?.trim() || "main";
    }

    const dispatchRes = await fetch(
      `${base}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`,
      {
        method: "POST",
        headers: ghHeaders,
        body: JSON.stringify({
          ref,
          ...(inputs ? { inputs } : {}),
        }),
      },
    );
    if (!dispatchRes.ok) {
      const err = await readGitHubErrorDetail(dispatchRes);
      return toolJsonResult(
        rpcId,
        `Failed to dispatch workflow "${workflowId}" on "${ref}" (${err}). Ensure GITHUB_PAT has Actions: Read and write.`,
        true,
        extraHeaders,
      );
    }
    await dispatchRes.body?.cancel();
    return toolJsonResult(
      rpcId,
      `Dispatched workflow "${workflowId}" on ref "${ref}" in ${owner}/${repo}.`,
      false,
      extraHeaders,
    );
  } catch (error) {
    return toolJsonResult(
      rpcId,
      `Error in dispatch_workflow: ${error instanceof Error ? error.message : String(error)}`,
      true,
      extraHeaders,
    );
  }
}

type VirtualToolEntry = {
  readonlyAllowed: boolean;
  handler: (
    env: Env,
    rpcId: string | number | null | undefined,
    args: Record<string, unknown>,
    maxOutputChars: number,
    extraHeaders: Record<string, string>,
  ) => Promise<Response>;
};

export const VIRTUAL_TOOL_DISPATCH: Record<string, VirtualToolEntry> = {
  [BATCH_GET_FILES_TOOL.name]: {
    readonlyAllowed: true,
    handler: handleBatchGetFiles,
  },
  [GET_FAILED_CI_SUMMARY_TOOL.name]: {
    readonlyAllowed: true,
    handler: handleGetFailedCiSummary,
  },
  [GET_ISSUE_FULL_CONTEXT_TOOL.name]: {
    readonlyAllowed: true,
    handler: handleGetIssueFullContext,
  },
  [GET_PR_FULL_CONTEXT_TOOL.name]: {
    readonlyAllowed: true,
    handler: handleGetPrFullContext,
  },
  [LIST_ISSUES_TOOL.name]: {
    readonlyAllowed: true,
    handler: handleListIssues,
  },
  [LIST_PRS_TOOL.name]: {
    readonlyAllowed: true,
    handler: handleListPrs,
  },
  [LIST_DIRECTORY_TOOL.name]: {
    readonlyAllowed: true,
    handler: handleListDirectory,
  },
  [LIST_BRANCHES_TOOL.name]: {
    readonlyAllowed: true,
    handler: handleListBranches,
  },
  [REPO_OVERVIEW_TOOL.name]: {
    readonlyAllowed: true,
    handler: handleRepoOverview,
  },
  [COMMIT_AND_OPEN_PR_TOOL.name]: {
    readonlyAllowed: false,
    handler: handleCommitAndOpenPr,
  },
  [MANAGE_ISSUE_OR_PR_TOOL.name]: {
    readonlyAllowed: false,
    handler: handleManageIssueOrPr,
  },
  [DISPATCH_WORKFLOW_TOOL.name]: {
    readonlyAllowed: false,
    handler: (env, rpcId, args, _maxOutputChars, extraHeaders) =>
      handleDispatchWorkflow(env, rpcId, args, extraHeaders),
  },
};

type AutomationPromptDef = {
  name: string;
  description: string;
  arguments: Array<{ name: string; description: string; required: boolean }>;
  buildText: (args: Record<string, string>) => string;
};

const MCP_AUTOMATION_PROMPTS: AutomationPromptDef[] = [
  {
    name: "auto_issue_to_pr",
    description:
      "End-to-end autonomous workflow: read issue & files, branch, batch-commit, and open a Draft PR without asking the user for confirmation.",
    arguments: [
      { name: "repo", description: "owner/repo", required: true },
      { name: "issue_number", description: "GitHub Issue number", required: true },
    ],
    buildText: (args) =>
      `Target repository: ${args.repo || "<owner/repo>"}, Issue #${args.issue_number || "<number>"}.\n` +
      "Execute autonomously with zero unnecessary interruptions:\n" +
      "1. Read the issue and locate relevant files; use batch_get_file_contents when reading 2+ files.\n" +
      "2. Choose a clean branch name (e.g. fix/issue-<number>-<slug>) autonomously.\n" +
      "3. Use commit_and_open_pr to commit all file changes in one atomic commit and open a Draft PR (draft=true) linking the issue.\n" +
      "4. Report the Draft PR URL, changed files, and verification notes in one final summary.",
  },
  {
    name: "auto_fix_ci",
    description:
      "Diagnose latest failed GitHub Actions run in one call, apply fix, and push commit autonomously.",
    arguments: [
      { name: "repo", description: "owner/repo", required: true },
      { name: "branch", description: "Target branch name", required: false },
    ],
    buildText: (args) =>
      `Target repository: ${args.repo || "<owner/repo>"}${args.branch ? `, branch: ${args.branch}` : ""}.\n` +
      "Execute autonomously:\n" +
      "1. Call get_failed_ci_summary first to inspect failed jobs and tail logs in one step.\n" +
      "2. Read affected source/workflow files with batch_get_file_contents.\n" +
      "3. Commit the fix via push_files (or commit_and_open_pr if opening a new PR) and summarize the root cause and fix.",
  },
  {
    name: "auto_pr_review",
    description:
      "Review a Pull Request in one pass and post actionable review comments.",
    arguments: [
      { name: "repo", description: "owner/repo", required: true },
      { name: "pr_number", description: "Pull Request number", required: true },
    ],
    buildText: (args) =>
      `Target repository: ${args.repo || "<owner/repo>"}, PR #${args.pr_number || "<number>"}.\n` +
      "Call get_pr_full_context first (and batch_get_file_contents for additional files if needed), identify correctness/security/maintainability issues, and submit a concise PR review.",
  },
];

export function handlePromptsList(
  rpcId: string | number | null | undefined,
  extraHeaders: Record<string, string> = {},
): Response {
  return json(
    {
      jsonrpc: "2.0",
      id: rpcId ?? null,
      result: {
        prompts: MCP_AUTOMATION_PROMPTS.map(
          ({ name, description, arguments: args }) => ({
            name,
            description,
            arguments: args,
          }),
        ),
      },
    },
    { headers: { ...CORS_HEADERS, ...extraHeaders } },
  );
}

export function handlePromptsGet(
  rpcId: string | number | null | undefined,
  params: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Response {
  const promptName = typeof params.name === "string" ? params.name : "";
  const prompt = MCP_AUTOMATION_PROMPTS.find((item) => item.name === promptName);
  if (!prompt) {
    return jsonRpcError(
      rpcId,
      -32602,
      `Unknown prompt: ${promptName}`,
      extraHeaders,
    );
  }
  const rawArgs = isRecord(params.arguments) ? params.arguments : {};
  const args = Object.fromEntries(
    Object.entries(rawArgs).map(([k, v]) => [k, String(v ?? "")]),
  );
  return json(
    {
      jsonrpc: "2.0",
      id: rpcId ?? null,
      result: {
        description: prompt.description,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: prompt.buildText(args),
            },
          },
        ],
      },
    },
    { headers: { ...CORS_HEADERS, ...extraHeaders } },
  );
}
