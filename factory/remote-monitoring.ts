import type { PluginTools } from "@ampcode/plugin";
import type { ThreadID } from "./persistence";

type MonitoringTools = PluginTools & { isConnected?(): boolean };

type Coverage = {
  status: "unavailable" | "absent" | "watching";
  subscription?: string;
};
type Check = {
  name: string;
  attempt: number;
  id: string;
  status: "pending" | "passed" | "failed";
  // Both still fail the mandatory gate; reporting preserves the actual conclusion.
  disposition?: "cancelled" | "skipped";
};
type CI = {
  available: boolean;
  required?: string[];
  // Latest attributable attempt per check, even when the current rollup is incomplete.
  checks?: Check[];
  coverage: Coverage;
};

export type Publication = {
  repository: string;
  branch: string;
  revision: string;
  attempt: number;
  worker: ThreadID;
  coordinator: ThreadID;
  pending?: "push" | "pr";
  ci: CI;
  review?: {
    pr: number;
    available: boolean;
    coverage: Coverage;
    finding?: string | null;
    prState?: "opened" | "closed-unmerged";
  };
  repairHold?: string;
};

type Target = { coordinator: ThreadID } & (
  | { kind: "ci"; revision: string; branch: string }
  | { kind: "pr-comments"; pr: number }
);

export type RemoteMonitoring = {
  repository: string;
  /** Read current exact-commit CI, never an event payload. @throws On unavailable evidence. */
  ci(
    revision: string,
  ): Promise<{ revision: string; required: string[]; checks: Check[] }>;
  /** Read current actionable review evidence for the exact head. @throws On unavailable evidence. */
  review?(
    pr: number,
    merged?: boolean,
  ): Promise<{
    revision: string;
    finding: string | null;
    prState?: "closed-unmerged";
  }>;
  /** Find matching, active coverage. Null proves absence, not an ambiguous or failed read. */
  subscription(
    target: Target,
    tools?: MonitoringTools,
    recover?: boolean,
  ): Promise<string | null>;
  /** Register one target. The caller confirms the result through subscription(). */
  subscribe(target: Target, tools?: MonitoringTools): Promise<void>;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? { ...value }
    : {};
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const sha = /^[a-f0-9]{40}$/;
const slug = /^[\w-]+\/[\w.-]+$/;
const branchName = /^[\w./-]+$/;
const identifier = /^[\w:./-]{1,200}$/;

function matchingWatch(
  row: Record<string, unknown>,
  repository: string,
  target: Target,
) {
  if (
    row.repository !== repository ||
    row.thread !== target.coordinator ||
    row.filter_kind !== target.kind
  )
    return false;
  if (target.kind === "pr-comments") return row.pr_number === target.pr;
  return (
    row.commit_sha === target.revision &&
    (row.branch ?? target.branch) === target.branch &&
    row.ci_event === "workflow_run" &&
    [row.workflow, row.workflow_file, row.check_name, row.status_context].every(
      (filter) => filter == null,
    )
  );
}

function enabledWatch(row: Record<string, unknown>) {
  return (
    row.enabled === true &&
    row.waiting_for_reopen === false &&
    (row.expires_at === null ||
      (typeof row.expires_at === "string" &&
        Date.parse(row.expires_at) > Date.now()))
  );
}

function connectedMonitoring(tools?: MonitoringTools) {
  if (!tools || tools.isConnected?.() === false)
    throw new Error("Amp monitoring tools disconnected");
  return tools;
}

function blockedWatchId(rows: Record<string, unknown>[]) {
  const [row] = rows;
  if (
    rows.length === 1 &&
    row &&
    enabledWatch(row) &&
    typeof row.blocked_reason === "string" &&
    matches(row.subscription_id, identifier)
  )
    return row.subscription_id;
}

/** Bind monitoring to the coordinator's existing Amp GitHub connection. */
export function ampSubscriptions(
  repository: string,
): Pick<RemoteMonitoring, "subscription" | "subscribe"> {
  const subscription: RemoteMonitoring["subscription"] = async (
    target,
    tools,
    recover,
  ) => {
    const reply = record(
      await connectedMonitoring(tools).call("amp.list_github_subscriptions", {
        scope: "this-thread",
      }),
    );
    const rows: unknown = reply.subscriptions;
    if (!Array.isArray(rows)) throw new Error("Invalid Amp subscription list");
    const matchesTarget = rows
      .map(record)
      .filter((row) => matchingWatch(row, repository, target));
    if (!matchesTarget.length) return null;
    const active = matchesTarget.filter(
      (row) => enabledWatch(row) && row.blocked_reason === null,
    );
    const id = active[0]?.subscription_id;
    const blocked = recover && blockedWatchId(matchesTarget);
    if (blocked) {
      await connectedMonitoring(tools).call("amp.update_github_subscription", {
        subscription_id: blocked,
        enabled: true,
      });
      return subscription(target, tools);
    }
    if (active.length !== 1 || !matches(id, identifier))
      throw new Error("Amp subscription coverage is not uniquely active");
    return id;
  };
  return {
    subscription,
    async subscribe(target, tools) {
      const identity =
        target.kind === "ci"
          ? {
              title: `CI for ${target.revision.slice(0, 7)}`,
              commit_sha: target.revision,
            }
          : {
              title: `PR #${target.pr} comments and reviews`,
              pr_number: target.pr,
            };
      await connectedMonitoring(tools).call("amp.create_github_subscription", {
        ...identity,
        repository,
        filter_kind: target.kind,
        destination: "this-thread",
        thread: target.coordinator,
      });
    },
  };
}

function completePage(value: unknown, key: string) {
  const page = record(value);
  const rows: unknown = page[key];
  if (!Array.isArray(rows) || page.total_count !== rows.length)
    throw new Error("Incomplete GitHub Actions evidence");
  return rows.map(record);
}

function actionsCheckStatus({
  status,
  conclusion,
}: Record<string, unknown>): Check["status"] {
  if (status === "completed" && typeof conclusion === "string")
    return conclusion === "success" ? "passed" : "failed";
  if (conclusion === null && (status === "queued" || status === "in_progress"))
    return "pending";
  throw new Error("Unknown GitHub Actions check status");
}

function actionsRun(
  value: Record<string, unknown> | undefined,
  revision: string,
) {
  const { id, run_attempt: attempt, head_sha: head } = value ?? {};
  if (head !== revision || !positive(id) || !positive(attempt))
    throw new Error("Invalid exact-commit GitHub Actions run identity");
  return { id, attempt };
}

function reportDisposition(value: unknown) {
  return value === "cancelled" || value === "skipped" ? value : undefined;
}

function publicGitHubRequest(url: URL) {
  return fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { accept: "application/vnd.github+json" },
  });
}

function reviewHead(value: unknown, merged: boolean) {
  const pull = record(value);
  const { sha: revision } = record(pull.head);
  const expected = merged
    ? pull.state === "closed" && pull.merged === true
    : pull.state === "open";
  if (!expected || !matches(revision, sha))
    throw new Error(merged ? "Missing merged PR head" : "Missing open PR head");
  return revision;
}

function latestOwnerFinding(rows: unknown[], revision: string) {
  const latest = new Map<number, { id: number; state: unknown }>();
  // GitHub lists reviews chronologically. A comment does not supersede a decision.
  for (const value of rows) {
    const { id, state, user, commit_id, author_association } = record(value);
    if (commit_id !== revision || author_association !== "OWNER") continue;
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(String(state)))
      continue;
    const author = record(user).id;
    if (!positive(id) || !positive(author))
      throw new Error("Invalid PR review identity");
    latest.set(author, { id, state });
  }
  const findings = [...latest.values()].filter(
    ({ state }) => state === "CHANGES_REQUESTED",
  );
  return findings.length
    ? String(Math.max(...findings.map(({ id }) => id)))
    : null;
}

/** Read formal repository-owner decisions for a public PR's current head.
 * @throws On incomplete review history, unavailable evidence, or a changed PR head.
 */
export function publicPullReview(
  repository: string,
  request = publicGitHubRequest,
) {
  if (!slug.test(repository) || /\/\.{1,2}$/.test(repository))
    throw new Error("Invalid public review repository");
  return async (pr: number, merged = false) => {
    if (!positive(pr)) throw new Error("Invalid pull request number");
    const url = `https://api.github.com/repos/${repository}/pulls/${pr}`;
    async function read(suffix: string): Promise<unknown> {
      const response = await request(new URL(`${url}${suffix}`));
      // ponytail: refuse multi-page reviews until a complete paginated snapshot is needed.
      if (!response.ok || response.headers.get("link")?.includes('rel="next"'))
        throw new Error("Incomplete GitHub PR review evidence");
      return response.json();
    }
    const pull = record(await read(""));
    const head = record(pull.head).sha;
    if (
      !merged &&
      pull.state === "closed" &&
      pull.merged === false &&
      matches(head, sha)
    )
      return {
        revision: head,
        finding: null,
        prState: "closed-unmerged" as const,
      };
    const revision = reviewHead(pull, merged);
    const reviews = await read("/reviews?per_page=100");
    if (
      !Array.isArray(reviews) ||
      reviewHead(await read(""), merged) !== revision
    )
      throw new Error("PR review evidence changed during the read");
    return { revision, finding: latestOwnerFinding(reviews, revision) };
  };
}

/** Read an explicitly named public workflow and its required jobs without credentials.
 * @throws On invalid configuration, ambiguous runs, or incomplete or stale API evidence.
 */
export function publicActionsCI(
  repository: string,
  { workflow, required }: { workflow: string; required: string[] },
  request = publicGitHubRequest,
): RemoteMonitoring["ci"] {
  if (
    !slug.test(repository) ||
    /\/\.{1,2}$/.test(repository) ||
    !/^[\w-][\w.-]*\.ya?ml$/.test(workflow) ||
    !required.length ||
    new Set(required).size !== required.length ||
    !required.every((name) => identifier.test(name))
  )
    throw new Error("Invalid public Actions monitoring configuration");
  const base = `https://api.github.com/repos/${repository}`;
  async function read(path: string): Promise<unknown> {
    const response = await request(new URL(`${base}/actions/${path}`));
    if (!response.ok)
      throw new Error(`GitHub Actions read: ${response.status}`);
    return response.json();
  }

  return async (revision) => {
    if (!sha.test(revision)) throw new Error("Invalid Actions revision");
    const runs = completePage(
      await read(
        `workflows/${workflow}/runs?head_sha=${revision}&per_page=100`,
      ),
      "workflow_runs",
    );
    if (runs.length !== 1)
      throw new Error("Expected one workflow run on the exact revision");
    const { id, attempt } = actionsRun(runs[0], revision);

    const jobs = completePage(
      await read(`runs/${id}/attempts/${attempt}/jobs?per_page=100`),
      "jobs",
    );
    const checks = jobs.flatMap<Check>((job) => {
      const { name, id: check } = job;
      if (!matches(name, identifier))
        throw new Error("Invalid Actions job name");
      if (!required.includes(name)) return [];
      if (
        !positive(check) ||
        job.run_id !== id ||
        job.run_attempt !== attempt ||
        job.head_sha !== revision ||
        job.check_run_url !== `${base}/check-runs/${check}`
      )
        throw new Error("Actions job does not match the exact run attempt");
      const status = actionsCheckStatus(job);
      const disposition = reportDisposition(job.conclusion);
      return [
        {
          name,
          id: String(check),
          attempt,
          status,
          ...(disposition && { disposition }),
        },
      ];
    });
    const current = actionsRun(record(await read(`runs/${id}`)), revision);
    if (current.id !== id || current.attempt !== attempt)
      throw new Error("GitHub Actions attempt changed during the read");
    return { revision, required, checks };
  };
}

/** Validate a request for a previously published revision, without accepting caller-supplied proof.
 * @throws On invalid ticket, branch, revision or PR identity.
 */
export function publicationRequest(value: unknown) {
  const { ticket, branch, revision, pr, expectPr } = record(value);
  if (
    !matches(ticket, /^[\w-]+$/) ||
    !matches(branch, branchName) ||
    !matches(revision, sha) ||
    (pr !== undefined && !positive(pr)) ||
    (expectPr !== undefined && typeof expectPr !== "boolean")
  )
    throw new Error("Invalid publication identity");
  return { ticket, branch, revision, pr, expectPr };
}

function validCoverage({ status, subscription }: Record<string, unknown>) {
  return (
    ((status === "unavailable" || status === "absent") &&
      (subscription === undefined || matches(subscription, identifier))) ||
    (status === "watching" && matches(subscription, identifier))
  );
}

function validChecks(value: unknown): value is Check[] {
  if (!Array.isArray(value) || !value.length) return false;
  const rows = value.map(record);
  return (
    new Set(rows.map(({ name }) => name)).size === rows.length &&
    rows.every(
      ({ name, attempt, id, status, disposition }) =>
        matches(name, identifier) &&
        positive(attempt) &&
        matches(id, identifier) &&
        (status === "pending" || status === "passed" || status === "failed") &&
        (disposition === undefined ||
          (status === "failed" &&
            reportDisposition(disposition) !== undefined)),
    )
  );
}

/** Only a current complete snapshot can report pending or a terminal result. */
export function ciStatus(ci: CI) {
  if (!ci.available || !ci.checks?.length) return "unavailable";
  if (ci.checks.some(({ status }) => status === "failed")) return "failed";
  return ci.checks.every(({ status }) => status === "passed")
    ? "passed"
    : "pending";
}

function validReview(value: unknown) {
  if (value === undefined) return true;
  const { pr, available, coverage, finding, prState } = record(value);
  return (
    positive(pr) &&
    typeof available === "boolean" &&
    validCoverage(record(coverage)) &&
    validPRState(prState, available) &&
    (finding == null || matches(finding, identifier))
  );
}

function validPRState(state: unknown, available: boolean) {
  if (state === "closed-unmerged") return !available;
  return state === undefined || state === "opened";
}

function requiredNames(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    new Set(value).size === value.length &&
    value.every((name: unknown) => matches(name, identifier))
  );
}

function validCI(value: unknown) {
  const { available, checks, required, coverage } = record(value);
  if (typeof available !== "boolean" || !validCoverage(record(coverage)))
    return false;
  if (required !== undefined && !requiredNames(required)) return false;
  return validCIResults(available, required, checks);
}

function validCIResults(
  available: boolean,
  required: string[] | undefined,
  checks: unknown,
) {
  if (checks === undefined) return !available || required?.length === 0;
  if (!validChecks(checks) || required?.length === 0) return false;
  return !available || required === undefined || coversChecks(required, checks);
}
function coversChecks(required: string[], checks: Check[]) {
  return (
    checks.length === required.length &&
    checks.every((c) => required.includes(c.name))
  );
}

/** Refuse malformed persisted delivery and monitoring records. */
export function validPublication(value: unknown): value is Publication {
  const {
    repository,
    branch,
    revision,
    attempt,
    worker,
    coordinator,
    pending,
    ci,
    review,
    repairHold,
  } = record(value);
  return (
    matches(repository, slug) &&
    matches(branch, branchName) &&
    matches(revision, sha) &&
    positive(attempt) &&
    matches(worker, /^T-[\w-]+$/) &&
    matches(coordinator, /^T-[\w-]+$/) &&
    (pending === undefined || pending === "push" || pending === "pr") &&
    validCI(ci) &&
    (repairHold === undefined || matches(repairHold, identifier)) &&
    validReview(review)
  );
}

async function coverage(
  adapter: RemoteMonitoring,
  target: Target,
  prior: Coverage,
  register: boolean,
  tools?: MonitoringTools,
): Promise<Coverage> {
  try {
    let subscription = await adapter.subscription(target, tools, register);
    if (subscription === null && register) {
      await adapter.subscribe(target, tools);
      subscription = await adapter.subscription(target, tools);
    }
    if (subscription === null) return { ...prior, status: "absent" };
    if (matches(subscription, identifier))
      return { status: "watching", subscription };
  } catch {
    // Registration may have succeeded. The next reconciliation reads before writing again.
  }
  return { ...prior, status: "unavailable" };
}

function currentAttempt(check: Check, prior: Check | undefined) {
  return (
    !prior ||
    check.attempt > prior.attempt ||
    (check.attempt === prior.attempt &&
      check.id === prior.id &&
      (prior.status === "pending" ||
        (check.status === prior.status &&
          (!prior.disposition || check.disposition === prior.disposition))))
  );
}

function reconcileChecks(ci: CI, required: string[], checks: Check[]) {
  if (!requiredNames(required) || !Array.isArray(checks)) return;
  if (!required.length) return emptyPolicy(ci, checks);
  if (!validChecks(checks)) return;
  const names = new Set(required);

  const latest = new Map(ci.checks?.map((check) => [check.name, check]));
  const attributable = checks.filter(({ name }) => names.has(name));
  const current = attributable.filter((check) =>
    currentAttempt(check, latest.get(check.name)),
  );
  for (const check of current) latest.set(check.name, check);

  // Carried-forward rows protect against stale attempts but cannot complete this read.
  const incomplete = attributable.length < names.size;
  const available =
    current.length === names.size &&
    current.length === checks.length &&
    current.length === latest.size;
  const known = [...latest.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  return {
    ci: {
      ...ci,
      available,
      required,
      checks: known.length ? known : undefined,
    },
    incomplete,
  };
}

function emptyPolicy(ci: CI, checks: Check[]) {
  if (checks.length || ci.checks) return;
  return { ci: { ...ci, available: true, required: [] }, incomplete: false };
}

async function ciEvidence(adapter: RemoteMonitoring, publication: Publication) {
  const { revision, ci } = publication;
  try {
    const evidence = await adapter.ci(revision);
    if (evidence.revision === revision) {
      const result = reconcileChecks(ci, evidence.required, evidence.checks);
      if (result) return result;
    }
  } catch {
    // Only current, attributable evidence can clear a monitoring gap.
  }
  return { ci: { ...ci, available: false }, incomplete: false };
}

/** Read exact-head CI after merge without requiring an active subscription. */
export async function terminalPublicationCI(
  adapter: RemoteMonitoring,
  publication: Publication,
): Promise<CI> {
  const { ci } = await ciEvidence(adapter, publication);
  return ci;
}

async function reviewFinding(
  adapter: RemoteMonitoring,
  pr: number,
  revision: string,
) {
  try {
    const result = await adapter.review?.(pr);
    if (result?.revision !== revision) return { available: false };
    if (result.prState === "closed-unmerged")
      return { available: false, prState: "closed-unmerged" as const };
    if (result.finding === null || matches(result.finding, identifier))
      return {
        available: true,
        finding: result.finding,
        prState: "opened" as const,
      };
  } catch {
    // Read failure neither clears a review nor becomes a finding.
  }
  return { available: false };
}

/** Read current remote facts and independently recover missing CI and PR coverage. */
export async function reconcilePublication(
  adapter: RemoteMonitoring,
  publication: Publication,
  tools?: MonitoringTools,
): Promise<Publication> {
  const { coordinator, revision, branch, review } = publication;
  const { ci, incomplete } = await ciEvidence(adapter, publication);
  const needsCoverage =
    incomplete ||
    !ci.checks ||
    ci.checks.some(({ status }) => status === "pending");
  return {
    ...publication,
    ci: {
      ...ci,
      coverage: await coverage(
        adapter,
        { kind: "ci", coordinator, revision, branch },
        ci.coverage,
        needsCoverage,
        tools,
      ),
    },
    ...(review && {
      review: {
        ...review,
        ...(await reviewFinding(adapter, review.pr, publication.revision)),
        coverage: await coverage(
          adapter,
          {
            kind: "pr-comments",
            coordinator,
            pr: review.pr,
          },
          review.coverage,
          true,
          tools,
        ),
      },
    }),
  };
}
