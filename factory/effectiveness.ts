import { join } from "node:path";
import {
  effectivenessRecords,
  evidenceOutcomes,
  fullyVerified,
  rejectionStopPrefix,
  runCheckpoint,
  type Run,
} from "./persistence";
import { validPublication, type Publication } from "./remote-monitoring";

const actions = [
  "admitted",
  "sent",
  "report-received",
  "gate-started",
  "gate-returned",
  "gate-interrupted",
  "review-sent",
  "review-verdict",
  "review-skipped",
  "accepted",
  "landed-outside",
  "landed-pending-full",
  "full-gate-passed",
  "full-gate-failed",
  "full-gate-stale",
  "full-gate-review-rejected",
  "full-gate-interrupted",
  "rejected",
  "escalated",
  "parked",
  "repair-resumed",
  "rebase-intended",
  "rebased",
  "blocked",
  "uncertain",
  "preparation-failed",
  "stop-recorded",
  "provider-recovered",
  "provider-continuation-sent",
  "publication-prepared",
  "publication-monitoring",
  "publication-confirmed",
  "publication-repair-held",
  "merge-recorded",
] as const;

const timeBasis = {
  firstPassCI:
    "Exact attempt-1 submitted SHA and first remote check attempts; distinct ticket deliveries",
  currentCI:
    "Exact current candidate or landed SHA, separate from any PR merge commit",
  repair:
    "First recorded landing to the observation deadline; maturity is elapsed time, not incident coverage",
  queueToStart: "Admission to first delivery of the worker brief",
  startToFirstProof: "First worker brief delivery to first candidate receipt",
  verification:
    "First worker attempt's gate start to its recorded return, including internal reruns",
  reviewWait: "First sent cold-review request to its exact candidate verdict",
  integration:
    "Pre-landing gate or review clearance to local landing of the same SHA and worker attempt",
  blocked:
    "Recorded stop to recorded continuation or landing, summed per delivery; open stops separate",
  unfinishedAge:
    "Admission, or first worker brief for legacy runs, to report time; not active coding time",
  recovery:
    "Distinct rejected and corrected worker attempts and distinct rebase identities per ticket",
  humanIntervention:
    "Distinct same-worker repair resumes with recorded human confirmation; not a total of unrecorded activity",
};

type Records = NonNullable<ReturnType<typeof effectivenessRecords>>;
type Event = Records["events"][number];
type CIState =
  | "pending"
  | "failed"
  | "cancelled"
  | "skipped"
  | "stale-revision"
  | "unavailable"
  | "no-ci"
  | "passed";
type Facts = ReturnType<typeof facts>;

function token(value: unknown, pattern: RegExp) {
  return typeof value === "string" && pattern.exec(value)?.[0] === value
    ? value
    : null;
}

const revision = (value: unknown) => token(value, /^[a-f0-9]{40}$/);
const thread = (value: unknown) => token(value, /^T-[\w-]+$/);
const attempt = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;

function payload(detail: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(detail);
    if (value && typeof value === "object" && !Array.isArray(value))
      return { ...value };
  } catch {
    // Legacy events sometimes carried plain text rather than identity fields.
  }
  return {};
}

function facts(rows: Event[], now: number) {
  return rows.flatMap(({ id, at, action, detail }) => {
    const ms = Date.parse(at);
    if (!Number.isFinite(ms) || ms > now) return [];
    const fields = payload(
      detail.startsWith(rejectionStopPrefix)
        ? detail.slice(rejectionStopPrefix.length)
        : detail,
    );
    return [{ id, at, ms, action, fields, detail }];
  });
}

function publicationHistory(events: Facts) {
  return events.flatMap(({ action, fields, id, ms, at }) =>
    [
      "publication-confirmed",
      "publication-monitoring",
      "publication-prepared",
    ].includes(action) && validPublication(fields)
      ? [{ publication: fields, id, ms, at }]
      : [],
  );
}

function inspectCI(ci: Publication["ci"]): CIState {
  if (!ci.available) return "unavailable";
  if (ci.required?.length === 0) return "no-ci";
  const states = ci.checks?.map((check) => check.disposition ?? check.status);
  if (!states?.length) return "unavailable";
  return (
    (["failed", "cancelled", "skipped", "pending"] as const).find((s) =>
      states.includes(s),
    ) ?? "passed"
  );
}

function firstCI(
  history: Publication[],
  first: string | null,
  worker: string | null,
): CIState {
  if (!first || !worker) return "unavailable";
  const initial = history.filter((p) => p.attempt === 1 && p.worker === worker);
  const exact = initial.filter((p) => p.revision === first);
  if (!exact.length)
    return initial.some((p) => !p.pending) ? "stale-revision" : "unavailable";
  // Never combine successes from different repositories or required-check sets.
  const scopes = new Set(
    exact
      .filter(({ pending, ci }) => !pending && ci.available)
      .map(({ repository, ci }) =>
        JSON.stringify([
          repository,
          [...(ci.required ?? ci.checks?.map((c) => c.name) ?? [])].sort(),
        ]),
      ),
  );
  const outcomes = exact.map(initialSnapshot);
  return (
    (
      ["failed", "cancelled", "skipped", "passed", "pending", "no-ci"] as const
    ).find(
      (s) => outcomes.includes(s) && (s !== "passed" || scopes.size === 1),
    ) ?? "unavailable"
  );
}

function initialSnapshot({ ci, pending }: Publication): CIState {
  const first = ci.checks?.filter((c) => c.attempt === 1) ?? [];
  // Partial snapshots may prove an attributable first failure, never a passing set.
  const terminal = (["failed", "cancelled", "skipped"] as const).find((s) =>
    first.some((c) => (c.disposition ?? c.status) === s),
  );
  if (terminal) return terminal;
  return !pending && first.length === (ci.checks?.length ?? 0)
    ? inspectCI(ci)
    : "unavailable";
}
function currentCI(
  publication: Publication | undefined,
  worker: string | null,
  head: string | null,
  currentAttempt: number | null,
  history: Publication[],
): CIState {
  if (
    !publication ||
    publication.pending ||
    !head ||
    !worker ||
    !currentAttempt
  )
    return "unavailable";
  if (!matchesCandidate(publication, head, worker, currentAttempt))
    return "stale-revision";
  return inspectCI(
    supersededChecks(publication, history)
      ? { ...publication.ci, available: false }
      : publication.ci,
  );
}

function matchesCandidate(
  p: Publication,
  head: string,
  worker: string,
  attempt: number,
) {
  return p.revision === head && p.worker === worker && p.attempt === attempt;
}

function supersededChecks(current: Publication, history: Publication[]) {
  const exact = history.filter(
    (p) =>
      p.repository === current.repository &&
      p.revision === current.revision &&
      p.worker === current.worker &&
      p.attempt === current.attempt,
  );
  return current.ci.checks?.some((check) =>
    exact.some((p) =>
      p.ci.checks?.some(
        (c) => c.name === check.name && c.attempt > check.attempt,
      ),
    ),
  );
}

function elapsed(
  start: Facts[number] | undefined,
  end: Facts[number] | undefined,
) {
  return start && end && end.id > start.id && end.ms >= start.ms
    ? end.ms - start.ms
    : null;
}

function landed(event: Facts[number]) {
  return event.action === "accepted"
    ? revision(event.detail)
    : ["landed-outside", "landed-pending-full"].includes(event.action)
      ? revision(event.fields.revision)
      : null;
}

function gateFlow(events: Facts, number: number | null) {
  const began = events.find(
    (e) => e.action === "gate-started" && number === Number(e.detail),
  );
  const returned = events.find(
    (e) =>
      e.id > (began?.id ?? Infinity) &&
      e.action === "gate-returned" &&
      e.fields.attempt === number &&
      ["gate-passed", "gate-failed", "post-gate-changed"].includes(
        String(e.fields.gateOutcome),
      ),
  );
  const interrupted = events.some(
    (e) =>
      e.action === "gate-interrupted" &&
      e.id > (began?.id ?? Infinity) &&
      e.id < (returned?.id ?? Infinity),
  );
  return { returned, duration: interrupted ? null : elapsed(began, returned) };
}

function reviewFlow(events: Facts, ticket: string) {
  const sent = events.find(
    (e) =>
      e.action === "review-sent" &&
      e.fields.ticket === ticket &&
      revision(e.fields.revision) &&
      attempt(e.fields.attempt),
  );
  const result =
    sent &&
    events.find(
      (e) =>
        e.action === "review-verdict" &&
        e.id > sent.id &&
        e.fields.ticket === ticket &&
        e.fields.attempt === sent.fields.attempt &&
        e.fields.revision === sent.fields.revision &&
        e.fields.stage === sent.fields.stage &&
        ["pass", "issues"].includes(String(e.fields.kind)),
    );
  return { sent, result, duration: elapsed(sent, result) };
}

function blockedFlow(events: Facts, now: number) {
  let start: Facts[number] | undefined;
  const intervals: number[] = [];
  for (const event of events) {
    if (
      [
        "blocked",
        "escalated",
        "parked",
        "uncertain",
        "stop-recorded",
        "preparation-failed",
      ].includes(event.action)
    )
      start ??= event;
    else if (start && resumesWork(event)) {
      const duration = elapsed(start, event);
      if (duration !== null) intervals.push(duration);
      start = undefined;
    }
  }
  return {
    completedMs: intervals.length ? intervals.reduce((a, b) => a + b, 0) : null,
    openAgeMs: start ? now - start.ms : null,
  };
}

function resumesWork(event: Facts[number]) {
  return (
    [
      "repair-resumed",
      "provider-recovered",
      "provider-continuation-sent",
      "sent",
    ].includes(event.action) || landed(event)
  );
}

function rejectedAttempt({ action, fields }: Facts[number]) {
  const n = attempt(fields.attempt);
  if (!n) return null;
  if (
    action === "rejected" &&
    fields.nextAttempt === n + 1 &&
    [
      "report-invalid",
      "gate-failed",
      "review-rejected",
      "target-changed",
    ].includes(String(fields.reason))
  )
    return n;
  return ["escalated", "parked"].includes(action) &&
    fields.reason === "verification-rejected"
    ? n
    : null;
}

function correctionsFor(events: Facts, worker: string | null) {
  const corrections = new Set<number>();
  if (!worker) return corrections;
  let pending: number | null = null;
  for (const e of events) {
    pending = correctionRequested(e, worker) ?? pending;
    if (e.action === "sent" && e.detail === worker && pending !== null) {
      corrections.add(pending);
      pending = null;
    }
  }
  return corrections;
}

function correctionRequested(e: Facts[number], worker: string) {
  if (e.action === "rejected" && rejectedAttempt(e) !== null)
    return attempt(e.fields.nextAttempt);
  if (e.action === "repair-resumed" && e.fields.thread === worker)
    return attempt(e.fields.attempt);
  return null;
}

function recovery(events: Facts, run: Run | undefined, worker: string | null) {
  const rejections = new Set(
    events.map(rejectedAttempt).filter((n) => n !== null),
  );
  const resumes = events.filter(
    (e) =>
      e.action === "repair-resumed" &&
      e.fields.thread === worker &&
      attempt(e.fields.attempt),
  );
  const corrections = correctionsFor(events, worker);
  const reevaluated = new Set(
    events
      .filter(
        (e) =>
          e.action === "rebased" &&
          revision(e.fields.from) &&
          revision(e.fields.revision),
      )
      .map((e) => `${String(e.fields.from)}:${String(e.fields.revision)}`),
  );
  return {
    rejectedAttempts: [...rejections].sort((a, b) => a - b),
    correctedAttempts: [...corrections].sort((a, b) => a - b),
    staleBaseRechecks: reevaluated.size,
    awaitingCorrection: !!(run && "repair" in run && run.repair),
    repaired: !!(
      run?.kind === "done" &&
      corrections.has(run.attempt ?? 0) &&
      fullyVerified(run)
    ),
    humanConfirmedCorrections: new Set(
      resumes
        .filter(
          (e) =>
            e.fields.humanConfirmation &&
            typeof e.fields.humanConfirmation === "object",
        )
        .map((e) => e.fields.attempt),
    ).size,
  };
}

function confirmedMergedPR(
  run: Run | undefined,
  publication: Publication | undefined,
) {
  if (
    run?.kind !== "done" ||
    !publication ||
    run.merge?.evidence?.monitoredRepository !== publication.repository ||
    !fullyVerified(run, publication)
  )
    return;
  return {
    repository: publication.repository,
    pr: run.merge.pr,
    revision: publication.revision,
    state: "merged" as const,
  };
}

function publishedPRs(history: ReturnType<typeof publicationHistory>) {
  const requests = new Map<
    string,
    {
      repository: string;
      pr: number;
      state: "opened" | "merged" | "closed-unmerged";
      revision: string;
    }
  >();
  for (const { publication: p } of history) {
    if (!p.review || p.pending) continue;
    requests.set(`${p.repository}:${p.review.pr}`, {
      repository: p.repository,
      pr: p.review.pr,
      state: p.review.prState ?? "opened",
      revision: p.revision,
    });
  }
  return requests;
}

function pullRequests(
  history: ReturnType<typeof publicationHistory>,
  run: Run | undefined,
  publication: Publication | undefined,
) {
  const requests = publishedPRs(history);
  const confirmed = confirmedMergedPR(run, publication);
  const merge = run?.kind === "done" ? run.merge : undefined;
  if (confirmed)
    requests.set(`${confirmed.repository}:${confirmed.pr}`, confirmed);
  else if (merge) {
    const match = [...requests.entries()].find(
      ([, pr]) =>
        pr.pr === merge.pr &&
        pr.revision === merge.evidence?.head &&
        (!merge.evidence.monitoredRepository ||
          merge.evidence.monitoredRepository === pr.repository),
    );
    if (match) requests.set(match[0], { ...match[1], state: "merged" });
  }
  return [...requests.values()];
}

function candidateReports(events: Facts) {
  return events.filter(
    (e) =>
      e.action === "report-received" &&
      e.fields.reportKind === "candidate" &&
      revision(e.fields.revision) &&
      attempt(e.fields.attempt),
  );
}

function candidateHead(reports: Facts, number: number | null) {
  const heads = new Set(
    reports
      .filter((e) => e.fields.attempt === number)
      .map((e) => revision(e.fields.revision)),
  );
  return heads.size === 1 ? ([...heads][0] ?? null) : null;
}

function candidateIdentity(run: Run | undefined, reports: Facts) {
  const checkpoint = runCheckpoint(run);
  const number = attempt(
    checkpoint && "attempt" in checkpoint ? checkpoint.attempt : null,
  );
  const worker = workerFor(checkpoint);
  const rebase =
    checkpoint?.kind === "running" ? checkpoint.rebased : undefined;
  const head =
    run?.kind === "done"
      ? revision(run.revision)
      : rebase?.at === "verified"
        ? revision(rebase.revision)
        : candidateHead(reports, number);
  return { worker, head, number };
}

function workerFor(run: Run | undefined) {
  return thread(run && "thread" in run ? run.thread : null);
}

function atRevision(at: number | undefined, head: string | null) {
  return at === undefined
    ? null
    : { at: new Date(at).toISOString(), revision: head };
}

function mergeReference(merge: Extract<Run, { kind: "done" }>["merge"]) {
  return merge
    ? {
        pr: merge.pr,
        revision: revision(merge.commit),
        head: revision(merge.evidence?.head),
        at: merge.at,
      }
    : null;
}

function landingFacts(
  run: Run | undefined,
  events: Facts,
  head: string | null,
) {
  const firstEvent = events.find((e) => landed(e));
  const done = run?.kind === "done" ? run : undefined;
  const firstAt = firstEvent?.ms ?? landedAt(done);
  const firstLanding = atRevision(
    firstAt,
    firstEvent ? landed(firstEvent) : head,
  );
  return {
    firstEvent,
    firstAt,
    firstLanding,
    accepted: atRevision(done?.acceptedAt, head),
    merge: mergeReference(done?.merge),
  };
}

function landedAt(run: Extract<Run, { kind: "done" }> | undefined) {
  return run?.fullGate?.landedAt ?? run?.acceptedAt;
}

function gateRevision(events: Facts, gate: Facts[number]) {
  if (gate.fields.revision !== undefined) return revision(gate.fields.revision);
  // Legacy gate events omit the SHA. A later rebase can change HEAD without a new report.
  const source = events.findLast(
    (e) =>
      e.id < gate.id &&
      (e.action === "rebase-intended" ||
        e.action === "rebased" ||
        (e.action === "report-received" &&
          e.fields.reportKind === "candidate")),
  );
  return source?.action === "report-received" &&
    source.fields.attempt === gate.fields.attempt
    ? revision(source.fields.revision)
    : null;
}

function localLanding(events: Facts, run: Extract<Run, { kind: "done" }>) {
  const landing = events.findLast((e) => landed(e) === run.revision);
  if (run.fullGate)
    return landing?.action === "landed-pending-full" &&
      landing.fields.id === run.fullGate.id
      ? landing
      : undefined;
  return landing?.action === "accepted" ? landing : undefined;
}

function preLandingClearance(
  events: Facts,
  ticket: string,
  run: Extract<Run, { kind: "done" }>,
  landing: Facts[number],
) {
  const decision = events.findLast((e) => {
    if (e.id >= landing.id || e.fields.attempt !== run.attempt) return false;
    if (e.action === "gate-returned")
      return gateRevision(events, e) === run.revision;
    return (
      (e.action === "review-sent" || e.action === "review-verdict") &&
      e.fields.ticket === ticket &&
      e.fields.revision === run.revision &&
      e.fields.stage === "post-graft"
    );
  });
  if (
    decision?.action === "gate-returned" &&
    decision.fields.gateOutcome === "gate-passed"
  )
    return decision;
  if (decision?.action === "review-verdict" && decision.fields.kind === "pass")
    return decision;
}

function integrationTime(events: Facts, ticket: string, run: Run | undefined) {
  if (run?.kind !== "done" || !attempt(run.attempt) || !revision(run.revision))
    return null;
  const landing = localLanding(events, run);
  return landing
    ? elapsed(preLandingClearance(events, ticket, run, landing), landing)
    : null;
}

function deliveryFlow(
  events: Facts,
  now: number,
  ticket: string,
  worker: string | null,
  firstProof: Facts[number] | undefined,
  run: Run | undefined,
) {
  const admission = events.find((e) => e.action === "admitted");
  const start = events.find((e) => e.action === "sent" && e.detail === worker);
  const gate = gateFlow(events, 1);
  const review = reviewFlow(events, ticket);
  const ageStart = admission ?? start;
  const blocked = blockedFlow(events, now);
  const done = fullyVerified(run);
  return {
    flow: {
      queueToStart: elapsed(admission, start),
      startToFirstProof: elapsed(start, firstProof),
      verification: gate.duration,
      reviewWait: review.duration,
      integration: integrationTime(events, ticket, run),
      blocked: blocked.completedMs,
    },
    openBlockedAgeMs: blocked.openAgeMs,
    unfinished: !done,
    unfinishedAgeMs: !done && ageStart ? now - ageStart.ms : null,
  };
}

function repairWindow(
  events: Facts,
  history: ReturnType<typeof publicationHistory>,
  landing: ReturnType<typeof landingFacts>,
  worker: string | null,
  now: number,
  windowMs: number,
  repairedHead: string | null,
) {
  const landingAt = landing.firstAt;
  const within =
    landingAt === undefined
      ? []
      : events.filter((e) => e.ms >= landingAt && e.ms < landingAt + windowMs);
  const repairHints = within.filter((e) => {
    if (e.action !== "publication-repair-held") return false;
    const prior = history.findLast((p) => p.id < e.id)?.publication;
    return repairMatches(prior, landing.firstLanding?.revision, worker);
  });
  const nativeRepair = repairedHead
    ? completedScheduledRepair(within, landing.firstEvent, repairedHead)
    : null;
  return {
    window:
      landingAt === undefined
        ? "unknown"
        : now >= landingAt + windowMs
          ? "mature"
          : "under-observation",
    coverage: "unavailable",
    confirmed: null,
    confirmedNativeRepair: nativeRepair,
    suspectedEventIds: repairHints.map((e) => e.id),
  };
}

function completedScheduledRepair(
  events: Facts,
  landing: Facts[number] | undefined,
  repairedHead: string,
) {
  if (
    landing?.action !== "landed-pending-full" ||
    typeof landing.fields.id !== "string"
  )
    return null;
  const failed = events.find(
    (e) =>
      e.id > landing.id &&
      ["full-gate-failed", "full-gate-review-rejected"].includes(e.action) &&
      e.fields.id === landing.fields.id &&
      e.fields.revision === landing.fields.revision,
  );
  if (!failed) return null;
  if (repairedHead === landed(landing)) return null;
  const repaired = events.find(
    (e) =>
      e.id > failed.id &&
      e.action === "landed-pending-full" &&
      landed(e) === repairedHead,
  );
  if (!repaired) return null;
  const verified = events.find(
    (e) =>
      e.id > repaired.id &&
      e.action === "full-gate-passed" &&
      e.fields.id === repaired.fields.id &&
      e.fields.revision === repairedHead,
  );
  return verified
    ? {
        failureEventId: failed.id,
        landingEventId: repaired.id,
        verificationEventId: verified.id,
      }
    : null;
}

function repairMatches(
  prior: Publication | undefined,
  head: string | null | undefined,
  worker: string | null,
) {
  return (
    prior &&
    !prior.pending &&
    prior.revision === head &&
    prior.worker === worker
  );
}

function checkReferences(ci: Publication["ci"]) {
  return (
    ci.checks?.map(({ id, name, attempt, status, disposition }) => ({
      id,
      name,
      attempt,
      status,
      disposition,
    })) ?? []
  );
}

function publicationReference(
  publication: Publication | undefined,
  history: ReturnType<typeof publicationHistory>,
) {
  if (!publication) return null;
  const latest = history.findLast(
    ({ publication: p }) =>
      p.repository === publication.repository &&
      p.branch === publication.branch &&
      p.revision === publication.revision &&
      p.attempt === publication.attempt &&
      p.worker === publication.worker,
  );
  return {
    repository: publication.repository,
    branch: publication.branch,
    revision: publication.revision,
    attempt: publication.attempt,
    state: publication.pending ? "pending" : "published",
    pending: publication.pending ?? null,
    lastRecordedAt: latest?.at ?? null,
    required: publication.ci.required ?? null,
    checks: checkReferences(publication.ci),
  };
}

function sources(
  events: Facts,
  history: ReturnType<typeof publicationHistory>,
  evidence: Records["evidence"],
) {
  return {
    events: events.map(({ id, action, at }) => ({ id, action, at })),
    ci: history.map(({ id, publication: p }) => ({
      eventId: id,
      repository: p.repository,
      revision: p.revision,
      attempt: p.attempt,
      worker: p.worker,
      complete: p.ci.available,
      required: p.ci.required ?? null,
      checks: checkReferences(p.ci),
    })),
    evidence: evidence
      .filter(
        (e) =>
          revision(e.revision) &&
          attempt(e.attempt) &&
          token(e.sha256, /^[a-f0-9]{64}$/) &&
          Object.hasOwn(evidenceOutcomes, e.kind) &&
          (evidenceOutcomes[e.kind] as readonly string[]).includes(e.outcome),
      )
      .map(({ kind, revision, attempt, outcome, sha256, at }) => ({
        kind,
        revision,
        attempt,
        outcome,
        sha256,
        at,
      })),
  };
}

function delivery(records: {
  ticket: string;
  task: Records["tickets"][number] | undefined;
  run: Run | undefined;
  publication: Publication | undefined;
  events: Facts;
  evidence: Records["evidence"];
  now: number;
  windowMs: number;
}) {
  const { ticket, task, run, publication, events, evidence, now, windowMs } =
    records;
  const reports = candidateReports(events);
  const firstRevision = candidateHead(reports, 1);
  const { worker: savedWorker, head, number } = candidateIdentity(run, reports);
  const worker =
    savedWorker ?? thread(events.find((e) => e.action === "sent")?.detail);
  const history = publicationHistory(events);
  const submissions = history.map((e) => e.publication);
  if (publication) submissions.push(publication);
  const landing = landingFacts(run, events, head);
  const recoveryFacts = recovery(events, run, worker);
  const firstProof = reports.find(
    (e) => e.fields.attempt === 1 && e.fields.revision === firstRevision,
  );
  return {
    ticket,
    category: task?.size ?? null,
    definition: token(run?.definition, /^[a-f0-9]{64}$/),
    worker,
    firstRevision,
    current: { revision: head, attempt: number },
    eligibleCI: eligibleDelivery(reports, run, submissions),
    initialCI: firstCI(submissions, firstRevision, worker),
    currentCI: currentCI(publication, worker, head, number, submissions),
    accepted: landing.accepted,
    firstLanding: landing.firstLanding,
    merge: landing.merge,
    pullRequests: pullRequests(history, run, publication),
    publication: publicationReference(publication, history),
    postLandingGate: postLandingGate(run?.fullGate),
    repair: repairWindow(
      events,
      history,
      landing,
      worker,
      now,
      windowMs,
      recoveryFacts.repaired ? head : null,
    ),
    ...deliveryFlow(events, now, ticket, worker, firstProof, run),
    recovery: recoveryFacts,
    sources: sources(events, history, evidence),
  };
}

function eligibleDelivery(
  reports: Facts,
  run: Run | undefined,
  publications: Publication[],
) {
  return reports.length > 0 || run?.kind === "done" || publications.length > 0;
}

function postLandingGate(gate: Run["fullGate"]) {
  return gate
    ? { revision: revision(gate.revision), status: gate.status }
    : null;
}

function durationStats(values: (number | null)[]) {
  const sorted = values.filter((v) => v !== null).sort((a, b) => a - b);
  const count = sorted.length;
  const middle = Math.floor(count / 2);
  return {
    medianMs:
      count === 0
        ? null
        : count % 2
          ? sorted[middle]
          : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2,
    p90Ms: sorted[Math.ceil(count * 0.9) - 1] ?? null,
    count,
    eligible: values.length,
  };
}

function outcomes(rows: ReturnType<typeof delivery>[]) {
  const knownPRs = new Map(
    rows.flatMap((r) =>
      r.pullRequests.map((p) => [`${p.repository}:${p.pr}`, p.state] as const),
    ),
  );
  return {
    acceptedWithoutPRRecord: rows.filter(
      (r) =>
        r.accepted &&
        !r.merge &&
        !r.pullRequests.length &&
        r.publication?.pending !== "pr",
    ).length,
    locallyAccepted: rows.filter((r) => r.accepted).length,
    published: rows.filter((r) => r.publication?.state === "published").length,
    mergedDeliveries: rows.filter((r) => r.merge).length,
    pendingPRDeliveries: rows.filter((r) => r.publication?.pending === "pr")
      .length,
    openedPRs: [...knownPRs.values()].filter((state) => state === "opened")
      .length,
    closedUnmergedPRs: [...knownPRs.values()].filter(
      (state) => state === "closed-unmerged",
    ).length,
    postLandingPassed: rows.filter(
      (r) => r.postLandingGate?.status === "passed",
    ).length,
  };
}

function cohort(rows: ReturnType<typeof delivery>[]) {
  const eligible = rows.filter((row) => row.eligibleCI);
  const numerator = eligible.filter((row) => row.initialCI === "passed").length;
  const denominator = eligible.filter(({ initialCI }) =>
    ["passed", "failed", "cancelled", "skipped"].includes(initialCI),
  ).length;
  const unfinished = rows.filter((row) => row.unfinished);
  const byState = Object.fromEntries(
    [...Map.groupBy(eligible, (row) => row.currentCI)].map(([state, group]) => [
      state,
      group.length,
    ]),
  );
  return {
    category: rows[0]?.category ?? null,
    definition: rows[0]?.definition ?? null,
    deliveries: rows.length,
    outcomes: outcomes(rows),
    firstPassCI: {
      numerator,
      denominator,
      eligible: eligible.length,
      rate: denominator ? numerator / denominator : null,
      coverage: eligible.length ? denominator / eligible.length : null,
    },
    currentCI: { counts: byState, eligible: eligible.length },
    recovery: {
      rejectedAttempts: rows.reduce(
        (n, r) => n + r.recovery.rejectedAttempts.length,
        0,
      ),
      sameWorkerCorrections: rows.reduce(
        (n, r) => n + r.recovery.correctedAttempts.length,
        0,
      ),
      staleBaseRechecks: rows.reduce(
        (n, r) => n + r.recovery.staleBaseRechecks,
        0,
      ),
      awaitingCorrection: rows.filter((r) => r.recovery.awaitingCorrection)
        .length,
      repairedDeliveries: rows.filter((r) => r.recovery.repaired).length,
      eligible: rows.length,
    },
    humanIntervention: {
      confirmedCorrections: rows.reduce(
        (n, r) => n + r.recovery.humanConfirmedCorrections,
        0,
      ),
      total: null,
      coverage: "partial",
    },
    flow: {
      queueToStart: durationStats(rows.map((r) => r.flow.queueToStart)),
      startToFirstProof: durationStats(
        rows.map((r) => r.flow.startToFirstProof),
      ),
      verification: durationStats(rows.map((r) => r.flow.verification)),
      reviewWait: durationStats(rows.map((r) => r.flow.reviewWait)),
      integration: durationStats(rows.map((r) => r.flow.integration)),
      blocked: durationStats(rows.map((r) => r.flow.blocked)),
      unfinishedAge: durationStats(unfinished.map((r) => r.unfinishedAgeMs)),
    },
    repair: {
      mature: rows.filter((r) => r.repair.window === "mature").length,
      underObservation: rows.filter(
        (r) => r.repair.window === "under-observation",
      ).length,
      suspected: rows.filter((r) => r.repair.suspectedEventIds.length > 0)
        .length,
      confirmed: null,
      confirmedNativeRepairs: rows.filter((r) => r.repair.confirmedNativeRepair)
        .length,
      coverage: "unavailable",
    },
  };
}

function ownValue<T>(rows: Record<string, T> | undefined, ticket: string) {
  return rows && Object.hasOwn(rows, ticket) ? rows[ticket] : undefined;
}

function isDelivery(
  run: Run | undefined,
  publication: Publication | undefined,
  events: Facts,
  task: Records["tickets"][number] | undefined,
) {
  return run || publication || (events.length && task?.intake !== "planned");
}

/** Calculate all-time delivery and flow measures as of the read clock. @throws On invalid durable storage. */
export function effectivenessReport(
  directory: string,
  project: string,
  now: number,
  repairWindowDays: number,
) {
  const records = effectivenessRecords(join(directory, "factory"), actions);
  if (!records) return { durable: "missing" };
  const { state } = records;
  const byTicket = Map.groupBy(records.events, (e) => e.ticket);
  const evidenceByTicket = Map.groupBy(records.evidence, (e) => e.ticket);
  const tickets = new Map(records.tickets.map((t) => [t.id, t]));
  const ids = new Set([
    ...Object.keys(state.runs),
    ...Object.keys(state.publications ?? {}),
    ...tickets.keys(),
    ...byTicket.keys(),
  ]);
  const deliveries = [...ids].sort().flatMap((ticket) => {
    if (ticket === "factory" || !token(ticket, /^[\w-]+$/)) return [];
    const run = ownValue(state.runs, ticket);
    const publication = ownValue(state.publications, ticket);
    const task = tickets.get(ticket);
    const events = facts(byTicket.get(ticket) ?? [], now);
    if (!isDelivery(run, publication, events, task)) return [];
    return [
      delivery({
        ticket,
        task,
        run,
        publication,
        events,
        evidence: evidenceByTicket.get(ticket) ?? [],
        now,
        windowMs: repairWindowDays * 86_400_000,
      }),
    ];
  });
  return {
    durable: "available",
    project,
    asOf: new Date(now).toISOString(),
    latestEventAt: records.events.reduce<string | null>(
      (latest, e) =>
        Date.parse(e.at) <= now &&
        (!latest || Date.parse(e.at) > Date.parse(latest))
          ? e.at
          : latest,
      null,
    ),
    repairWindowDays,
    methodology: {
      timeBasis,
      firstPassFormula:
        "passed / (passed + failed + cancelled + skipped); coverage = known outcomes / eligible deliveries",
      firstPassExclusions:
        "No initial identity or outcome, pending, unavailable, stale, no CI",
      flowFormula:
        "Observed elapsed milliseconds only; median and nearest-rank p90; count / eligible",
      flowExclusions:
        "Missing, interrupted or incompatible timestamps are excluded, not zeroed",
      cohorts:
        "One row per ticket, split by recorded task size and pinned definition; null means unknown",
      limits:
        "Publication and CI are recorded observations, not live reads. Unreported repairs and interventions are unknown.",
    },
    cohorts: [
      ...Map.groupBy(deliveries, (row) =>
        JSON.stringify([row.category, row.definition]),
      ).values(),
    ].map(cohort),
    deliveries,
  };
}
