import type { ThreadID } from "./persistence";

type Coverage = {
  status: "unavailable" | "absent" | "watching";
  subscription?: string;
};
type Check = {
  name: string;
  attempt: number;
  id: string;
  status: "pending" | "passed" | "failed";
};
type CI = {
  available: boolean;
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
  ci: CI;
  review?: {
    pr: number;
    available: boolean;
    coverage: Coverage;
    finding?: string | null;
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
  review?(pr: number): Promise<{ revision: string; finding: string | null }>;
  /** Find matching, active coverage. Null proves absence, not an ambiguous or failed read. */
  subscription(target: Target): Promise<string | null>;
  /** Register one target. The caller confirms the result through subscription(). */
  subscribe(target: Target): Promise<void>;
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

/** Validate a request for a previously published revision, without accepting caller-supplied proof.
 * @throws On invalid ticket, branch, revision or PR identity.
 */
export function publicationRequest(value: unknown) {
  const { ticket, branch, revision, pr } = record(value);
  if (
    !matches(ticket, /^[\w-]+$/) ||
    !matches(branch, branchName) ||
    !matches(revision, sha) ||
    (pr !== undefined && !positive(pr))
  )
    throw new Error("Invalid publication identity");
  return { ticket, branch, revision, pr };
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
      ({ name, attempt, id, status }) =>
        matches(name, identifier) &&
        positive(attempt) &&
        matches(id, identifier) &&
        (status === "pending" || status === "passed" || status === "failed"),
    )
  );
}

/** Only a current complete snapshot can report pending or a terminal result. */
export function ciStatus(ci: CI) {
  if (!ci.available || !ci.checks) return "unavailable";
  if (ci.checks.some(({ status }) => status === "failed")) return "failed";
  return ci.checks.every(({ status }) => status === "passed")
    ? "passed"
    : "pending";
}

/** Refuse malformed persisted delivery and monitoring records. */
export function validPublication(value: unknown) {
  const {
    repository,
    branch,
    revision,
    attempt,
    worker,
    coordinator,
    ci,
    review,
    repairHold,
  } = record(value);
  const { available, checks, coverage: ciCoverage } = record(ci);
  const { pr, available: reviewAvailable, coverage, finding } = record(review);
  return (
    matches(repository, slug) &&
    matches(branch, branchName) &&
    matches(revision, sha) &&
    positive(attempt) &&
    matches(worker, /^T-[\w-]+$/) &&
    matches(coordinator, /^T-[\w-]+$/) &&
    typeof available === "boolean" &&
    validCoverage(record(ciCoverage)) &&
    ((!available && checks === undefined) || validChecks(checks)) &&
    (repairHold === undefined || matches(repairHold, identifier)) &&
    (review === undefined ||
      (positive(pr) &&
        typeof reviewAvailable === "boolean" &&
        validCoverage(record(coverage)) &&
        (finding === undefined ||
          finding === null ||
          matches(finding, identifier))))
  );
}

async function coverage(
  adapter: RemoteMonitoring,
  target: Target,
  prior: Coverage,
  register: boolean,
): Promise<Coverage> {
  try {
    let subscription = await adapter.subscription(target);
    if (subscription === null && register) {
      await adapter.subscribe(target);
      subscription = await adapter.subscription(target);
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
      (prior.status === "pending" || check.status === prior.status))
  );
}

function reconcileChecks(ci: CI, required: string[], checks: Check[]) {
  if (!Array.isArray(required) || !validChecks(checks)) return;
  const names = new Set(required);
  if (
    names.size !== required.length ||
    ![...names].every((name) => matches(name, identifier))
  )
    return;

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
    ci: { ...ci, available, checks: known.length ? known : undefined },
    incomplete,
  };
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

async function reviewFinding(
  adapter: RemoteMonitoring,
  pr: number,
  revision: string,
) {
  try {
    const result = await adapter.review?.(pr);
    if (
      result?.revision === revision &&
      (result.finding === null || matches(result.finding, identifier))
    )
      return { available: true, finding: result.finding };
  } catch {
    // Read failure neither clears a review nor becomes a finding.
  }
  return { available: false };
}

/** Read current remote facts and independently recover missing CI and PR coverage. */
export async function reconcilePublication(
  adapter: RemoteMonitoring,
  publication: Publication,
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
        ),
      },
    }),
  };
}
