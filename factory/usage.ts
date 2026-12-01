import type { Run, State, ThreadID } from "./persistence";

const usageSource = "amp-external-v2-thread-lifetime";
export const usageMembershipActions = [
  "started",
  "created",
  "review-created",
  "foreman-handoff",
  "observer-registered",
  "observer-removed",
];

type UsageResult =
  | { kind: "observed"; usage: ReturnType<typeof parseThreadUsage> }
  | {
      kind:
        | "missing-or-expired"
        | "inaccessible"
        | "unavailable"
        | "invalid-response";
    };

export type UsageObservation = {
  thread: ThreadID;
  at: string;
  result: UsageResult;
};

type Attribution =
  | { kind: "shared" }
  | { kind: "unassigned" }
  | {
      kind: "ticket";
      ticket: string;
      role: "worker" | "reviewer";
      ticketState: Run["kind"] | null;
    };

type MembershipEvent = {
  at: string;
  ticket: string;
  action: string;
  detail: string;
};
type MembershipChange = { thread: string; joins: boolean };
type Bounds = ReturnType<typeof usagePeriod>;
type MembershipWindow = { start: string; end: string | null };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Amp thread usage response");
  return { ...value };
}

function amount(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error("Invalid Amp thread usage number");
  return value;
}

function label(value: unknown) {
  if (typeof value !== "string" || !value.trim())
    throw new Error("Invalid Amp thread usage label");
  return value;
}

function buckets(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value))
    throw new Error("Invalid Amp thread usage buckets");
  return value.map(object);
}

/** Verify the documented single-thread payload and keep only its declared fields.
 * @throws On invalid usage or a mismatched thread.
 */
export function parseThreadUsage(thread: ThreadID, value: unknown) {
  const raw = object(value);
  if (
    raw.threadID !== thread ||
    !Array.isArray(raw.subThreadIDs) ||
    raw.subThreadIDs.length !== 0
  )
    throw new Error(
      "Amp usage response is not for exactly the requested thread",
    );
  return {
    threadID: thread,
    subThreadIDs: [],
    usage: amount(raw.usage),
    orbUsage: amount(raw.orbUsage),
    toolUsage: amount(raw.toolUsage),
    estimatedProviderCostAtListPriceUSD: amount(
      raw.estimatedProviderCostAtListPriceUSD,
    ),
    orbs: buckets(raw.orbs).map((orb) => ({
      size: orb.size === null ? null : label(orb.size),
      cpuCount: orb.cpuCount === null ? null : amount(orb.cpuCount),
      memoryMB: orb.memoryMB === null ? null : amount(orb.memoryMB),
      runtimeMs: amount(orb.runtimeMs),
      usage: amount(orb.usage),
    })),
    tools: buckets(raw.tools).map((tool) => ({
      tool: label(tool.tool),
      calls: amount(tool.calls),
      usage: amount(tool.usage),
    })),
    models: buckets(raw.models).map((model) => ({
      provider: label(model.provider),
      model: label(model.model),
      requests: amount(model.requests),
      inputTokens: amount(model.inputTokens),
      outputTokens: amount(model.outputTokens),
      cacheReadInputTokens: amount(model.cacheReadInputTokens),
      cacheCreationInputTokens: amount(model.cacheCreationInputTokens),
      usage: amount(model.usage),
      estimatedProviderCostAtListPriceUSD: amount(
        model.estimatedProviderCostAtListPriceUSD,
      ),
    })),
  };
}

/** Parse an ordered pair of canonical UTC observation timestamps. @throws On invalid bounds. */
export function usagePeriod(start: unknown, end: unknown) {
  for (const at of [start, end]) {
    if (
      typeof at !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at) ||
      !Number.isFinite(Date.parse(at)) ||
      new Date(at).toISOString() !== at
    )
      throw new Error(
        "Usage report requires canonical UTC timestamps with milliseconds",
      );
  }
  if (typeof start !== "string" || typeof end !== "string" || start >= end)
    throw new Error("Usage report end must be after start");
  return { start, end };
}

function runUsageThreads(run: Run) {
  const checkpoint =
    run.kind === "blocked"
      ? (run.repair ?? run.checkpoint)
      : run.kind === "parked"
        ? run.repair
        : run.kind === "uncertain"
          ? run.checkpoint
          : undefined;
  return [
    ["thread" in run ? run.thread : undefined, "worker"],
    [
      "review" in run ? run.review?.thread : checkpoint?.review?.thread,
      "reviewer",
    ],
  ] as const;
}

function ticketUsageThreads(state: State) {
  const cohort = new Map<ThreadID, Attribution>();
  const ticketRow = (
    ticket: string,
    role: "worker" | "reviewer",
  ): Attribution => ({
    kind: "ticket",
    ticket,
    role,
    ticketState: state.runs[ticket]?.kind ?? null,
  });
  for (const [ticket, run] of Object.entries(state.runs))
    for (const [thread, role] of runUsageThreads(run))
      if (thread) cohort.set(thread, ticketRow(ticket, role));
  for (const [thread, child] of Object.entries(state.foreman?.children ?? {}))
    if (thread.startsWith("T-"))
      cohort.set(`T-${thread.slice(2)}`, ticketRow(child.ticket, child.role));
  return cohort;
}

function usageCohort(state: State) {
  const cohort = ticketUsageThreads(state);
  for (const thread of [
    state.owner,
    state.foreman?.observer?.thread,
    ...(state.foreman?.retiredObservers ?? []),
    ...(state.foreman?.handoffs ?? []).map((row) => row.from),
  ])
    if (thread) cohort.set(thread, { kind: "shared" });
  return cohort;
}

function observedDelta(values: number[]) {
  const first = values[0];
  const last = values.at(-1);
  if (
    first === undefined ||
    last === undefined ||
    values.length < 2 ||
    values.some((value, index) => value < (values[index - 1] ?? value))
  )
    return null;
  return last - first;
}

function boundaryCoverage(
  bounds: ReturnType<typeof usagePeriod> | null,
  usd: number | null,
  period: ReturnType<typeof usagePeriod>,
) {
  if (usd === null)
    return {
      coverage: "missing",
      issue: bounds ? "counter-decreased" : "missing-boundary",
    };
  const exact = bounds?.start === period.start && bounds.end === period.end;
  return { coverage: exact ? "complete" : "partial", issue: null };
}

function threadPeriod(
  rows: UsageObservation[],
  period: ReturnType<typeof usagePeriod>,
) {
  const observed = rows.flatMap(({ at, result }) =>
    result.kind === "observed" && at >= period.start ? [{ at, ...result }] : [],
  );
  const first = observed[0];
  const last = observed.at(-1);
  const ampUsd = observedDelta(observed.map((row) => row.usage.usage));
  const estimates = observed.map(
    (row) => row.usage.estimatedProviderCostAtListPriceUSD,
  );
  // Zero may mean that Amp did not expose BYOK costs for this workspace or connection.
  const byokEstimatedUsd = estimates.every((value) => value > 0)
    ? observedDelta(estimates)
    : null;
  const latest = rows.at(-1);
  const observedBounds =
    first && last && first !== last ? { start: first.at, end: last.at } : null;
  return {
    ...boundaryCoverage(observedBounds, ampUsd, period),
    observedBounds,
    latest: latest ? { at: latest.at, kind: latest.result.kind } : null,
    lastObserved:
      rows.findLast((row) => row.result.kind === "observed") ?? null,
    ampUsd,
    byokEstimatedUsd,
  };
}

function sumObserved(values: (number | null)[]) {
  const present = values.filter((value) => value !== null);
  return present.length
    ? present.reduce((total, value) => total + value, 0)
    : null;
}

function sharedMembership(event: MembershipEvent): MembershipChange[] {
  if (event.action !== "foreman-handoff")
    return [
      { thread: event.detail, joins: event.action !== "observer-removed" },
    ];
  const detail = object(JSON.parse(event.detail));
  if (typeof detail.from !== "string" || typeof detail.to !== "string")
    return [];
  return [
    { thread: detail.from, joins: false },
    { thread: detail.to, joins: true },
  ];
}

function ticketMembership(
  event: MembershipEvent,
  cohort: ReadonlyMap<string, Attribution>,
  review: boolean,
): MembershipChange[] {
  const thread = review
    ? object(JSON.parse(event.detail)).thread
    : event.detail;
  if (typeof thread !== "string") return [];
  const attribution = cohort.get(thread);
  return attribution?.kind === "ticket" &&
    attribution.ticket === event.ticket &&
    attribution.role === (review ? "reviewer" : "worker")
    ? [{ thread, joins: true }]
    : [];
}

function membershipChanges(
  event: MembershipEvent,
  cohort: ReadonlyMap<string, Attribution>,
) {
  switch (event.action) {
    case "created":
    case "review-created":
      return ticketMembership(event, cohort, event.action === "review-created");
    default:
      return event.ticket === "factory"
        ? sharedMembership(event).filter(
            ({ thread }) => cohort.get(thread)?.kind === "shared",
          )
        : [];
  }
}

function applyMembership(
  windows: MembershipWindow[],
  at: string,
  joins: boolean,
) {
  const latest = windows.at(-1);
  if (joins) {
    if (latest?.end === null) return;
    if (latest && at < latest.end) return latest.end;
    windows.push({ start: at, end: null });
  } else if (latest?.end === null) {
    if (at < latest.start) {
      windows.pop();
      return latest.start;
    }
    latest.end = at;
  }
}

function membershipReplay() {
  const intervals = new Map<string, MembershipWindow[]>();
  const uncertain = new Set<string>();
  const pendingFloors = new Map<string, string>();
  function transition(
    at: string,
    { thread, joins }: MembershipChange,
    inherited: string,
  ) {
    const windows = intervals.get(thread) ?? [];
    const pending = pendingFloors.get(thread) ?? "";
    const floor = pending > inherited ? pending : inherited;
    pendingFloors.delete(thread);
    const reversed = at < floor ? floor : applyMembership(windows, at, joins);
    if (reversed) uncertain.add(thread);
    if (joins && reversed) pendingFloors.set(thread, reversed);
    intervals.set(thread, windows);
    return reversed ?? "";
  }
  function apply(at: string, changes: MembershipChange[]) {
    // A handoff replays its leave first, then passes any clock floor to its join.
    let floor = "";
    for (const change of changes) floor = transition(at, change, floor);
  }
  return { intervals, uncertain, apply };
}

function membershipIntervals(
  cohort: ReadonlyMap<string, Attribution>,
  events: MembershipEvent[],
) {
  const { apply, intervals, uncertain } = membershipReplay();
  for (const event of events) {
    const stamp = Date.parse(event.at);
    if (!Number.isFinite(stamp)) continue;
    const at = new Date(stamp).toISOString();
    apply(at, membershipChanges(event, cohort));
  }
  return { intervals, uncertain };
}

function intersect(window: MembershipWindow, period: Bounds): Bounds[] {
  const start = window.start > period.start ? window.start : period.start;
  const end = window.end && window.end < period.end ? window.end : period.end;
  return start < end ? [{ start, end }] : [];
}

function usageCoverage(covered: number, complete: number, eligible: number) {
  return !covered ? "missing" : complete === eligible ? "complete" : "partial";
}

function projectThread(
  thread: ThreadID,
  attribution: Attribution,
  rows: UsageObservation[],
  windows: Bounds[],
) {
  const segments = windows.map((bounds) => ({
    bounds,
    ...threadPeriod(
      rows.filter(({ at }) => at >= bounds.start && at <= bounds.end),
      bounds,
    ),
  }));
  const ampUsd = sumObserved(segments.map((row) => row.ampUsd));
  const complete = segments.filter((row) => row.coverage === "complete").length;
  return {
    thread,
    attribution,
    segments,
    ampUsd,
    byokEstimatedUsd: sumObserved(segments.map((row) => row.byokEstimatedUsd)),
    coverage: usageCoverage(Number(ampUsd !== null), complete, segments.length),
  };
}

function deliveryUsage(
  state: State,
  period: Bounds,
  cohort: ReadonlyMap<string, Attribution>,
  threads: ReturnType<typeof projectThread>[],
  unknownMembership: string[],
) {
  const start = Date.parse(period.start);
  const end = Date.parse(period.end);
  return Object.entries(state.runs).flatMap(([ticket, run]) => {
    if (run.kind !== "done" || run.acceptedAt === undefined) return [];
    if (run.acceptedAt <= start || run.acceptedAt > end) return [];
    const rows = threads.filter(
      ({ attribution }) =>
        attribution.kind === "ticket" && attribution.ticket === ticket,
    );
    const unknownThreads = unknownMembership.filter((id) => {
      const attribution = cohort.get(id);
      return attribution?.kind === "ticket" && attribution.ticket === ticket;
    }).length;
    const coveredThreads = rows.filter(({ ampUsd }) => ampUsd !== null).length;
    const completeThreads = rows.filter(
      ({ coverage }) => coverage === "complete",
    ).length;
    return [
      {
        ticket,
        revision: run.revision,
        coverage: usageCoverage(
          coveredThreads,
          completeThreads,
          rows.length + unknownThreads,
        ),
        coveredThreads,
        eligibleThreads: rows.length,
        unknownThreads,
        ampUsd: sumObserved(rows.map(({ ampUsd }) => ampUsd)),
        byokEstimatedUsd: sumObserved(
          rows.map(({ byokEstimatedUsd }) => byokEstimatedUsd),
        ),
      },
    ];
  });
}

function observationInstant(value: string) {
  const match =
    /^(\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,3})0*)?(Z|[+-]\d\d:\d\d)$/.exec(
      value,
    );
  if (!match) return null;
  const wall = `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}`;
  const utc = `${wall}Z`;
  if (new Date(utc).toJSON() !== utc) return null;
  const stamp = Date.parse(`${wall}${match[3]}`);
  if (!Number.isFinite(stamp)) return null;
  const instant = new Date(stamp).toISOString();
  return instant.length === utc.length ? instant : null;
}

function observationsByThread(observations: UsageObservation[], end: string) {
  const grouped = new Map<ThreadID, UsageObservation[]>();
  const ordered = observations
    .flatMap((row) => {
      const at = observationInstant(row.at);
      return at === null ? [] : [{ ...row, at }];
    })
    .sort((a, b) => a.at.localeCompare(b.at));
  for (const row of ordered) {
    if (row.at > end) break;
    const rows = grouped.get(row.thread) ?? [];
    if (rows.at(-1)?.at === row.at) continue;
    rows.push(row);
    grouped.set(row.thread, rows);
  }
  return grouped;
}

/** Sum covered intervals from events in durable order. The first observation at each instant wins. */
export function summarizeUsage(
  state: State,
  events: MembershipEvent[],
  observations: UsageObservation[],
  period: ReturnType<typeof usagePeriod>,
) {
  const cohort = usageCohort(state);
  const { intervals, uncertain } = membershipIntervals(cohort, events);
  const grouped = observationsByThread(observations, period.end);
  const threads = [...cohort.keys()].sort().flatMap((thread) => {
    const windows = (intervals.get(thread) ?? []).flatMap((window) =>
      intersect(window, period),
    );
    return windows.length
      ? [
          projectThread(
            thread,
            cohort.get(thread) ?? { kind: "unassigned" },
            grouped.get(thread) ?? [],
            windows,
          ),
        ]
      : [];
  });
  const unknownMembership = [...new Set([...cohort.keys(), ...grouped.keys()])]
    .sort()
    .filter(
      (thread) => uncertain.has(thread) || !intervals.get(thread)?.length,
    );
  const covered = threads.filter((row) => row.ampUsd !== null).length;
  const complete = threads.filter((row) => row.coverage === "complete").length;
  return {
    source: usageSource,
    period,
    coverage: usageCoverage(covered, complete, threads.length),
    coveredThreads: covered,
    completeThreads: complete,
    eligibleThreads: threads.length,
    ampUsd: sumObserved(threads.map((row) => row.ampUsd)),
    byokEstimatedUsd: sumObserved(threads.map((row) => row.byokEstimatedUsd)),
    byokCoverage:
      "unknown; list-price estimates exclude subscriptions and unsupported providers",
    unknownMembership,
    acceptedDeliveries: deliveryUsage(
      state,
      period,
      cohort,
      threads,
      unknownMembership,
    ),
    threads,
  };
}
