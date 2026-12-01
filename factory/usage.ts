import type { Run, State, ThreadID } from "./persistence";

export const usageSource = "amp-external-v2-thread-lifetime";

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
  parent: ThreadID | null;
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

/** Decode retained records with the same payload rules used on import. @throws On invalid storage. */
export function parseUsageResult(
  thread: ThreadID,
  value: unknown,
): UsageResult {
  const result = object(value);
  switch (result.kind) {
    case "observed":
      return {
        kind: "observed",
        usage: parseThreadUsage(thread, result.usage),
      };
    case "missing-or-expired":
    case "inaccessible":
    case "unavailable":
    case "invalid-response":
      return { kind: result.kind };
    default:
      throw new Error("Invalid retained usage result");
  }
}

/** Read only the approved thread. Do not follow redirects, retry, or retain response errors. */
export async function fetchThreadUsage(
  thread: ThreadID,
  token: string,
  request: (url: string, init: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
): Promise<UsageResult> {
  let response: Response;
  try {
    response = await request(
      `https://ampcode.com/api/v2/threads/${encodeURIComponent(thread)}/usage`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
      },
    );
  } catch {
    return { kind: "unavailable" };
  }
  if (response.status === 404) return { kind: "missing-or-expired" };
  if (response.status === 401 || response.status === 403)
    return { kind: "inaccessible" };
  if (response.status !== 200) return { kind: "unavailable" };
  try {
    return {
      kind: "observed",
      usage: parseThreadUsage(thread, await response.json()),
    };
  } catch {
    return { kind: "invalid-response" };
  }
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

/** The locally known native cohort, including retained workers, reviewers, and coordinators. */
export function usageCohort(state: State) {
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

/** Sum covered intervals, not lifetime totals. Input rows are unique and ordered by time. */
export function summarizeUsage(
  state: State,
  observations: UsageObservation[],
  period: ReturnType<typeof usagePeriod>,
) {
  const cohort = usageCohort(state);
  const grouped = new Map<ThreadID, UsageObservation[]>();
  for (const row of observations) {
    const rows = grouped.get(row.thread) ?? [];
    rows.push(row);
    grouped.set(row.thread, rows);
  }
  const threads = [...new Set([...cohort.keys(), ...grouped.keys()])]
    .sort()
    .map((thread) => {
      const rows = grouped.get(thread) ?? [];
      const parents = new Set(
        rows.flatMap(({ parent }) => (parent ? [parent] : [])),
      );
      const [parent] = parents;
      const inherited =
        parent && parents.size === 1 ? cohort.get(parent) : undefined;
      const attribution =
        cohort.get(thread) ??
        (inherited ? { ...inherited, parent } : { kind: "unassigned" });
      return { thread, attribution, ...threadPeriod(rows, period) };
    });
  const covered = threads.filter((row) => row.ampUsd !== null).length;
  const complete = threads.filter((row) => row.coverage === "complete").length;
  return {
    source: usageSource,
    period,
    coverage: !covered
      ? "missing"
      : complete === threads.length
        ? "complete"
        : "partial",
    coveredThreads: covered,
    completeThreads: complete,
    eligibleThreads: threads.length,
    ampUsd: sumObserved(threads.map((row) => row.ampUsd)),
    byokEstimatedUsd: sumObserved(threads.map((row) => row.byokEstimatedUsd)),
    byokCoverage:
      "unknown; list-price estimates exclude subscriptions and unsupported providers",
    threads,
  };
}
