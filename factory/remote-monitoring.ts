import type { ThreadID } from "./persistence";

type Coverage =
  { status: "unavailable" } | { status: "watching"; subscription: string };

type CI =
  | Coverage
  | { status: "passed" | "failed"; check: string; subscription?: string };

export type Publication = {
  repository: string;
  branch: string;
  revision: string;
  attempt: number;
  worker: ThreadID;
  coordinator: ThreadID;
  ci: CI;
  review?: { pr: number; coverage: Coverage; finding?: string | null };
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
  ): Promise<
    { revision: string } & (
      { status: "pending" } | { status: "passed" | "failed"; check: string }
    )
  >;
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
    status === "unavailable" ||
    (status === "watching" && matches(subscription, identifier))
  );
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
  } = record(value);
  const { status, check, subscription } = record(ci);
  const { pr, coverage, finding } = record(review);
  return (
    matches(repository, slug) &&
    matches(branch, branchName) &&
    matches(revision, sha) &&
    positive(attempt) &&
    matches(worker, /^T-[\w-]+$/) &&
    matches(coordinator, /^T-[\w-]+$/) &&
    (validCoverage(record(ci)) ||
      ((status === "passed" || status === "failed") &&
        matches(check, identifier) &&
        (subscription === undefined || matches(subscription, identifier)))) &&
    (review === undefined ||
      (positive(pr) &&
        validCoverage(record(coverage)) &&
        (finding === undefined ||
          finding === null ||
          matches(finding, identifier))))
  );
}

async function coverage(
  adapter: RemoteMonitoring,
  target: Target,
): Promise<Coverage> {
  try {
    let subscription = await adapter.subscription(target);
    if (subscription === null) {
      await adapter.subscribe(target);
      subscription = await adapter.subscription(target);
    }
    if (matches(subscription, identifier))
      return { status: "watching", subscription };
  } catch {
    // Registration may have succeeded. The next reconciliation reads before writing again.
  }
  return { status: "unavailable" };
}

async function ciEvidence(
  adapter: RemoteMonitoring,
  publication: Publication,
): Promise<CI> {
  const { coordinator, revision, branch } = publication;
  try {
    const evidence = await adapter.ci(revision);
    if (evidence.revision !== revision) return { status: "unavailable" };
    if (evidence.status === "pending")
      return coverage(adapter, { kind: "ci", coordinator, revision, branch });
    if (
      (evidence.status === "passed" || evidence.status === "failed") &&
      matches(evidence.check, identifier)
    ) {
      const subscription =
        "subscription" in publication.ci
          ? publication.ci.subscription
          : undefined;
      return {
        status: evidence.status,
        check: evidence.check,
        ...(subscription && { subscription }),
      };
    }
  } catch {
    // Only current, attributable evidence can clear a monitoring gap.
  }
  return { status: "unavailable" };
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
      return { finding: result.finding };
  } catch {
    // Read failure neither clears a review nor becomes a finding.
  }
  return {};
}

/** Read current remote facts and independently recover missing CI and PR coverage. */
export async function reconcilePublication(
  adapter: RemoteMonitoring,
  publication: Publication,
): Promise<Publication> {
  const { coordinator, review } = publication;
  const ci = await ciEvidence(adapter, publication);
  return {
    ...publication,
    ci,
    ...(review && {
      review: {
        pr: review.pr,
        ...(await reviewFinding(adapter, review.pr, publication.revision)),
        coverage: await coverage(adapter, {
          kind: "pr-comments",
          coordinator,
          pr: review.pr,
        }),
      },
    }),
  };
}
