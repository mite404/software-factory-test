import type { PluginTools, ThreadID } from "@ampcode/plugin";
import { createHash } from "node:crypto";
import { lastFire, shortestGapMinutes } from "./cron";
import {
  automationEnabled,
  fullyVerified,
  providerResetAt,
  type Run,
  type State,
  type Task,
} from "./persistence";

// The longest the one clock waits: the watchdog's own period. Automations only shorten it.
const watchdogMinutes = 30;

function recurrence(minutes: number) {
  return `RRULE:FREQ=MINUTELY;INTERVAL=${minutes}`;
}

type Automations = State["automations"];

function enabledAutomations(automations: Automations) {
  return Object.values(automations ?? {}).filter(automationEnabled);
}

// Whether a ticket can progress without the operator. A parked ticket and everything queued behind
// it cannot.
function canMove(state: State, task: Task) {
  const run = state.runs[task.id];
  return run
    ? run.kind !== "parked" && !fullyVerified(run)
    : task.intake !== "planned" &&
        task.after.every((id) => fullyVerified(state.runs[id]));
}

function unsentAlerts(state: State, run: Run) {
  return (run.watchdog?.alerts ?? []).filter(
    (alert) =>
      alert.acknowledgedAt === undefined &&
      !state.monitor?.notifications.some((sent) => sent.id === alert.id),
  );
}

// The operator must hear about a parked ticket before its clock stops.
function unannounced(state: State, run: Run) {
  return (
    run.kind === "parked" &&
    (run.incident?.delivery === "queued" || unsentAlerts(state, run).length > 0)
  );
}

/** Whether the clock should run: the factory is started and has an enabled automation, work that
 * can move without the operator, or a parked ticket the operator has not been told about.
 */
export function wantsClock(
  state: State,
  queue: Task[],
  automations: Automations,
) {
  return (
    state.enabled &&
    (enabledAutomations(automations).length > 0 ||
      Object.values(state.runs).some(
        (run) =>
          (run.kind === "done" && !fullyVerified(run)) ||
          unannounced(state, run),
      ) ||
      Object.entries(state.publications ?? {}).some(([ticket, publication]) => {
        const run = state.runs[ticket];
        return (
          !publication.pending &&
          !!publication.review &&
          run?.kind === "done" &&
          !run.merge &&
          run.revision === publication.revision &&
          run.attempt === publication.attempt
        );
      }) ||
      queue.some((task) => canMove(state, task)))
  );
}

// The single clock uses the shortest interval needed by stall checks or enabled automations.
function clockMinutes(automations: Automations, checkingStalls: boolean) {
  return Math.min(
    checkingStalls ? 1 : watchdogMinutes,
    ...enabledAutomations(automations).map((record) =>
      shortestGapMinutes(record.schedule),
    ),
  );
}

// ponytail: fixed ceilings on paying for an orb whose ticket stopped moving. Raise the working one
// if a real build, gate or review stays in one stage for longer.
const workingMs = 2 * 60 * 60 * 1000;
const idleMs = 30 * 60 * 1000;

/** Whether the factory's orb must stay awake at `at`: a ticket can move without the operator and
 * the factory made progress recently, within two hours while a worker, gate or review is active
 * and within 30 minutes otherwise. A provider limit holds nothing until its reset, then counts
 * as progress at that moment.
 */
export function needsOrb(state: State, queue: Task[], at: number) {
  const resetOf = (run: Run | undefined) => {
    const limit = run?.incident?.providerLimit;
    return limit ? providerResetAt(limit) : 0;
  };
  const lastChange = Math.max(
    0,
    ...Object.values(state.runs)
      .flatMap((run) => [run.stageAt ?? 0, resetOf(run)])
      .filter((time) => time <= at),
  );
  return (
    state.enabled &&
    queue.some((task) => {
      const run = state.runs[task.id];
      const working =
        run &&
        !["blocked", "preparation-failed", "uncertain"].includes(run.kind);
      return (
        canMove(state, task) &&
        resetOf(run) <= at &&
        at - lastChange < (working ? workingMs : idleMs)
      );
    })
  );
}

/** Schedule one wake of the orb's own thread a minute after each provider reset. The orb sleeps
 * through a limit, and only its own thread's schedule wakes it; a Foreman on a runner inside it is
 * asleep too. Each limit is reserved before the call and never retried, so a lost reply cannot
 * schedule it twice.
 */
// ponytail: an early recovery or a pause leaves the wake in place; it costs one short turn. Save
// the schedule ID and clear it if that happens often.
export async function wakeOrbAfterReset(
  state: State,
  tools: PluginTools | undefined,
  orbThread: ThreadID | undefined,
  at: number,
  save: (ticket: string) => void,
) {
  if (!tools || !orbThread || !state.enabled) return;
  // The watchdog already runs on this thread, so its own wake reaches the orb.
  if (orbThread === (state.foreman?.observer?.thread ?? state.owner)) return;
  for (const [ticket, run] of Object.entries(state.runs)) {
    const limit = run.kind === "done" ? undefined : run.incident?.providerLimit;
    if (!limit || limit.orbWake || limit.continuation) continue;
    const reset = providerResetAt(limit);
    if (reset <= at) continue;
    limit.orbWake = "sending";
    save(ticket);
    try {
      await tools.call("amp.set_schedule", {
        title: "Wake orb after provider reset",
        prompt:
          "The software factory in this orb waited for a model provider limit to reset. This wake only starts the orb; the factory continues by itself. Do not run commands or change the factory. Reply with one short line saying the orb is awake.",
        schedule: `${anchor(reset + 60_000)}\nRRULE:FREQ=MINUTELY;COUNT=1`,
        schedule_label: "Once, after the provider reset",
        run_mode: "existing",
        thread: orbThread,
      });
      limit.orbWake = "sent";
    } catch {
      limit.orbWake = "unknown";
    }
    save(ticket);
  }
}

/** Names of enabled automations whose latest scheduled minute at or before `at` is not before the
 * time they were armed and is later than their last run. However many wakes were missed, that is
 * one name once; a send that was recorded, even with an unknown outcome, is never due again.
 */
export function dueAutomations(state: State, at: number) {
  return Object.entries(state.automations ?? {})
    .filter(([, record]) => {
      if (!automationEnabled(record)) return false;
      const fire = lastFire(record.schedule, at);
      return (
        fire !== undefined &&
        fire >= record.armedAt &&
        (record.lastRunAt === undefined || fire > record.lastRunAt)
      );
    })
    .map(([name]) => name);
}

/** Standing rules for the observer thread; its schedule prompt repeats them on every wake. */
export const observerInstructions =
  "You are the factory observer. Use only the factory control actions reconcile and status-summary, and message-foreman to message the native owner. On every wake or message, call reconcile, then status-summary, and compare it with the last summary in this thread. Send the owner one short message only when a run has a new incident ID, a higher attempt (a rejection or a resume) or newly became done (accepted), when the summary's due list holds an id you have not reported before in this thread, or when you received a Factory suspicion message about stale lifecycle progress. Report each due id exactly once, even if it stays listed on later wakes. Any other change of kind or stage, such as building to reviewing, is routine progress. Otherwise end your turn without any message. Never call any other factory action, never retry an action that failed, and never claim permission; the owner does every due item and decides every recovery.";

/** Stable identity of this factory at its original root and Git storage paths. */
export function watchdogFingerprint(root: string, directory: string) {
  return createHash("sha256")
    .update(`software-factory-watchdog-v1\0${root}\0${directory}`)
    .digest("hex");
}

function anchor(at: number) {
  return `DTSTART:${new Date(at)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z")}`;
}

function schedulePrompt(title: string, root: string, observer: boolean) {
  return observer
    ? `${title}. Factory root: ${root}. ${observerInstructions}`
    : `${title}. Factory root: ${root}. Read factory status and match this fingerprint to durable monitor state before acting. Use the supported factory reconcile action in this connected owner thread. Diagnose current incidents against private evidence and worker activity; use only the supported exact-incident recovery action after resolving its cause. For resume supply ticket, current incident ID and diagnosis decision; paused factories stay paused. Running or unknown activity retains the same worker. Never blindly resume, grant permission, replace a worker, accept code or retry an uncertain remote effect. Inspect actual schedule state after ambiguous create or clear; held sending/unknown alert reservations are not retry instructions. Do not separately notify for a reserved intent. Preserve unrelated schedules and second roots. Normal gates and cold review still apply. Report the current incident and next safe action briefly, or give one short no-change update. This wake grants no permission. The factory source's factory/config/agents/foreman/agent.md Saved watchdog turn section has further operating guidance; it need not exist in the managed repository.`;
}

/** Registration could not be confirmed; unlike persistence failures, owner control can continue. */
export class WatchdogUnavailable extends Error {
  /** @param holdsAlerts Whether operator alerts must wait too. A failed send is never repeated, so
   * an alert must not be spent on a tool bridge that just failed, or sent by a copied factory.
   */
  constructor(
    message: string,
    readonly holdsAlerts = false,
  ) {
    super(message);
  }
}

function scheduleRecord(raw: unknown): Record<string, unknown> | null {
  const value: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(
      "Unrecognized schedule result; inspect the connected tool bridge",
    );
  const result = value as Record<string, unknown>;
  if (typeof result.prompt !== "string" || typeof result.title !== "string")
    throw new Error("Unrecognized schedule fields");
  return result;
}

async function readSchedule(tools: PluginTools, thread?: ThreadID) {
  try {
    const schedule = scheduleRecord(
      await tools.call("amp.get_schedule", thread ? { thread } : {}),
    );
    if (thread && schedule && schedule.targetThreadID !== thread)
      throw new Error("Schedule target does not match the inspected thread");
    return schedule;
  } catch (error) {
    throw new WatchdogUnavailable(
      `Watchdog inspection failed: ${String(error)}`,
      true,
    );
  }
}

// The period of a plain minutely recurrence this factory could have installed (1 to 30 minutes),
// or undefined for any other shape.
function recurrenceMinutes(value: unknown) {
  if (typeof value !== "string") return;
  const rules = value
    .split(/\r?\n/)
    .filter((line) => line.startsWith("RRULE:"));
  if (rules.length !== 1) return;
  const fields = new URLSearchParams(rules[0]!.slice(6).replaceAll(";", "&"));
  const minutes = Number(fields.get("INTERVAL"));
  return [...fields.keys()].length === 2 &&
    fields.get("FREQ") === "MINUTELY" &&
    Number.isInteger(minutes) &&
    minutes > 0 &&
    minutes <= watchdogMinutes
    ? minutes
    : undefined;
}

// The instant as a compact wall clock in `zone`, comparable to a DTSTART line's digits.
function wallClock(zone: string, at: number) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}${parts.month}${parts.day}T${parts.hour}${parts.minute}${parts.second}`;
}

// The UTC instant as a DTSTART line's digits.
function utcClock(at: number) {
  return new Date(at).toISOString().replace(/[-:]|\.\d{3}Z$/g, "");
}

function matchingAnchor(schedule: string, wakeAt: number) {
  const lines = schedule.split(/\r?\n/);
  if (lines.includes(anchor(wakeAt))) return true;
  const zoned = /^DTSTART;TZID=([^:\r\n]+):(\d{8}T\d{6})\r?$/m.exec(schedule);
  if (!zoned) return false;
  try {
    return zoned[2] === wallClock(zoned[1]!, wakeAt);
  } catch {
    return false;
  }
}

// Whether the registration's first wake sits ahead of `at`, so the clock would not fire when an
// enabled automation or the watchdog itself needs it. A minute's grace covers a provider that
// rounds a fresh unanchored start up to the next minute; only a deliberate anchor sits further
// out. String comparison of one zone's wall clocks is exact, with no epoch conversion.
function delaysWake(schedule: string, at: number) {
  const grace = at + 60_000;
  const utc = /^DTSTART:(\d{8}T\d{6})Z\r?$/m.exec(schedule);
  if (utc) return utc[1]! > utcClock(grace);
  const zoned = /^DTSTART;TZID=([^:\r\n]+):(\d{8}T\d{6})\r?$/m.exec(schedule);
  if (!zoned) return false;
  try {
    return zoned[2]! > wallClock(zoned[1]!, grace);
  } catch {
    return false;
  }
}

// Amp disables a schedule whose wakes queue for an hour, as they do while the orb sleeps. Only the
// reason observed for that counts; any other disabled schedule stays drift for a person to resolve.
function disabledByAmp(current: Record<string, unknown>) {
  return (
    current.enabled === false && current.disabledReason === "last-run-failed"
  );
}

// The period of a usable existing-thread registration, or undefined when its shape drifted.
function ownedMinutes(current: Record<string, unknown>) {
  const trigger = current.trigger as { schedule?: unknown } | undefined;
  return current.runMode === "existing" &&
    (current.enabled === true || disabledByAmp(current))
    ? recurrenceMinutes(trigger?.schedule)
    : undefined;
}

// Whether the registration wakes as wanted. Without a wanted anchor, any start still in the
// future delays the clock, confirmed or not: an applied anchor whose confirmation was lost is
// just as delaying as a stale one, so judge the actual registration, not the recorded intent.
function anchored(schedule: string, wakeAt: number | undefined, at: number) {
  return wakeAt === undefined
    ? !delaysWake(schedule, at)
    : matchingAnchor(schedule, wakeAt);
}

function registration(
  current: Record<string, unknown> | null,
  expected: Record<string, unknown>,
  wakeAt: number | undefined,
  at: number,
) {
  if (current === null) return "missing";
  const marker = String(expected.fingerprint);
  if (
    ![current.title, current.prompt].some((value) =>
      String(value).includes(marker),
    )
  )
    return "conflict";
  const trigger = current.trigger as { schedule?: unknown } | undefined;
  const minutes = ownedMinutes(current);
  if (minutes === undefined) return "drifted";
  // Another period, or Amp disabling it, is this factory's own registration to update in place.
  return !disabledByAmp(current) &&
    minutes === Number(expected.interval ?? watchdogMinutes) &&
    anchored(trigger!.schedule as string, wakeAt, at)
    ? "owned"
    : "unanchored";
}

function satisfied(
  current: ReturnType<typeof registration>,
  wanted: boolean,
  actualWake?: number,
  expectedWake?: number,
) {
  return wanted
    ? current === "owned" && actualWake === expectedWake
    : ["missing", "conflict"].includes(current);
}

function ownedScheduleId(schedule: Record<string, unknown>) {
  if (typeof schedule.id !== "string" || !schedule.id)
    throw new WatchdogUnavailable(
      "Owned watchdog did not report a schedule ID",
    );
  return schedule.id;
}

function assertWritableRegistration(
  current: ReturnType<typeof registration>,
  monitor: NonNullable<State["monitor"]>,
) {
  if (current === "conflict") {
    monitor.schedule = "conflict";
    delete monitor.pendingThread;
    throw new WatchdogUnavailable(
      "Thread already has an unrelated schedule or a second factory root; preserve it",
    );
  }
  if (current === "drifted")
    throw new WatchdogUnavailable(
      "Owned watchdog configuration drifted; inspect recurrence, run mode and enabled state",
    );
}

function monitorState(
  state: State,
  fingerprint: string,
  thread: ThreadID | undefined,
  save: () => void,
) {
  if (state.monitor && state.monitor.fingerprint !== fingerprint) {
    state.monitor.schedule = "conflict";
    save();
    throw new WatchdogUnavailable(
      "Watchdog factory/root fingerprint changed; inspect ownership",
      true,
    );
  }
  state.monitor ??= { fingerprint, schedule: "checking", notifications: [] };
  const monitor = state.monitor;
  if (monitor.pendingThread && monitor.pendingThread !== thread) {
    monitor.schedule = "unknown";
    save();
    throw new WatchdogUnavailable(
      `Inspect uncertain watchdog effect on ${monitor.pendingThread} before changing threads`,
    );
  }
  return monitor;
}

async function changeRegistration(
  tools: PluginTools,
  expected: Record<string, unknown>,
  wanted: boolean,
  wakeAt: number | undefined,
  target: ThreadID | undefined,
  at: number,
  scheduleId?: string,
) {
  // Omitting the thread keeps the owner's own registration call exactly as observed.
  const thread = target ? { thread: target } : {};
  const minutes = Number(expected.interval);
  await tools
    .call(
      wanted
        ? scheduleId
          ? "amp.update_schedule"
          : "amp.set_schedule"
        : "amp.clear_schedule",
      wanted
        ? {
            title: expected.title,
            prompt: expected.prompt,
            schedule:
              wakeAt === undefined
                ? recurrence(minutes)
                : `${anchor(wakeAt)}\n${recurrence(minutes)}`,
            schedule_label:
              wakeAt === undefined
                ? `Every ${minutes} minutes`
                : `Provider reset, then every ${minutes} minutes`,
            run_mode: "existing",
            ...(scheduleId
              ? { schedule_id: scheduleId, enabled: true }
              : thread),
          }
        : thread,
    )
    .catch(() => undefined);
  // A lost acknowledgment is not a failed effect. Inspect before deciding anything else.
  return registration(await readSchedule(tools, target), expected, wakeAt, at);
}

async function sendNotification(
  monitor: NonNullable<State["monitor"]>,
  tools: PluginTools,
  notice: { id: string; title: string; body: string },
  now: () => number,
  save: () => void,
  acknowledge = () => {},
) {
  if (monitor.notifications.some((delivery) => delivery.id === notice.id))
    return;
  const at = now();
  if (!notificationCapacity(monitor, at)) return;
  const delivery = {
    id: notice.id,
    at,
    outcome: "sending" as "sending" | "sent" | "unknown",
  };
  monitor.notifications.push(delivery);
  save();
  try {
    await tools.call("amp.notify_user", {
      title: notice.title,
      body: notice.body,
    });
  } catch {
    delivery.outcome = "unknown";
    save();
    return;
  }
  delivery.outcome = "sent";
  acknowledge();
  save();
}

function clearReceipt(raw: unknown) {
  const reply: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (
    !reply ||
    typeof reply !== "object" ||
    !("deleted" in reply) ||
    reply.deleted !== true
  )
    throw new Error("Unrecognized schedule clear result");
}

/** Clear this factory's registration on another thread and confirm it by read-back.
 * @throws WatchdogUnavailable when the clear is unconfirmed.
 */
export async function removePreviousSchedule(
  tools: PluginTools,
  thread: ThreadID,
  fingerprint: string,
) {
  const expected = { fingerprint };
  // The anchor verdict is irrelevant here: anything but missing or conflict gets cleared.
  const previous = registration(
    await readSchedule(tools, thread),
    expected,
    undefined,
    Date.now(),
  );
  if (previous === "missing" || previous === "conflict") return;
  let problem: string | undefined;
  try {
    clearReceipt(await tools.call("amp.clear_schedule", { thread }));
  } catch (error) {
    problem = String(error);
  }
  const current = registration(
    await readSchedule(tools, thread),
    expected,
    undefined,
    Date.now(),
  );
  if (problem || (current !== "missing" && current !== "conflict"))
    throw new WatchdogUnavailable(
      ["Previous owner's watchdog clear is unconfirmed", problem]
        .filter(Boolean)
        .join(": "),
    );
}

async function clearPreviousOwner(
  state: State,
  handoff: NonNullable<State["foreman"]>["handoffs"][number],
  tools: PluginTools,
  save: () => void,
) {
  let problem: string | undefined;
  try {
    await removePreviousSchedule(
      tools,
      handoff.from,
      state.monitor!.fingerprint,
    );
  } catch (error) {
    problem = String(error);
  }
  const clear = problem === undefined ? "cleared" : "unreachable";
  const changed = state.foreman!.handoffs.filter(
    (previous) =>
      previous.from === handoff.from &&
      previous.clear !== "cleared" &&
      (previous.clear !== clear || previous.problem !== problem),
  );
  for (const previous of changed) {
    previous.clear = clear;
    if (problem === undefined) delete previous.problem;
    else previous.problem = problem;
  }
  if (changed.length) save();
  return changed.length > 0;
}

async function clearPreviousOwners(
  state: State,
  tools: PluginTools,
  save: () => void,
  at: number,
) {
  const monitor = state.monitor!;
  for (const [index, handoff] of (state.foreman?.handoffs ?? []).entries()) {
    // Hand-back makes this registration the current owner's wake, not stale cleanup.
    if (handoff.clear === "cleared" || handoff.from === state.owner) continue;
    const changed = await clearPreviousOwner(state, handoff, tools, save);
    if (!changed || handoff.clear !== "unreachable") continue;
    await sendNotification(
      monitor,
      tools,
      {
        id: `handoff-${index}`,
        title: "Factory watchdog cleanup unconfirmed",
        body: "The previous Foreman's watchdog clear could not be confirmed. New-owner registration proceeds independently. Read factory status for the handoff problem. Connected reconciles retry cleanup; do not clear unrelated schedules.",
      },
      () => at,
      save,
    );
  }
}

function settleMonitor(
  monitor: NonNullable<State["monitor"]>,
  schedule: "installed" | "cleared",
  save: () => void,
) {
  if (
    monitor.schedule === schedule &&
    monitor.pendingThread === undefined &&
    monitor.problem === undefined
  )
    return;
  monitor.schedule = schedule;
  delete monitor.pendingThread;
  delete monitor.problem;
  save();
}

// With an observer registered the owner's own registration is stale. Every connected owner
// reconcile clears it by read-back after the observer's state is confirmed, so a failed or
// interrupted cleanup is retried and its problem stays until the clear is confirmed.
async function clearOwnerSchedule(
  state: State,
  tools: PluginTools,
  fingerprint: string,
) {
  const observer = state.foreman?.observer?.thread;
  if (observer && state.owner && state.owner !== observer)
    await removePreviousSchedule(tools, state.owner, fingerprint);
}

/** Reconcile only this factory's existing-thread schedule under the lifecycle lock. The schedule
 * wakes the registered observer thread when there is one, and the connected owner otherwise.
 * `automations` is the snapshot the clock is fitted to; a first start passes the one it is about
 * to accept, before it is saved.
 * @throws On conflict, unavailable inspection, or an unconfirmed remote effect.
 */
export async function reconcileSchedule(
  root: string,
  directory: string,
  state: State,
  queue: Task[],
  tools: PluginTools | undefined,
  save: () => void,
  execute = true,
  thread: ThreadID | undefined = state.owner,
  at = Date.now(),
  automations: Automations = state.automations,
) {
  if (!tools) return;
  const fingerprint = watchdogFingerprint(root, directory);
  const monitor = monitorState(state, fingerprint, thread, save);
  const observer = state.foreman?.observer?.thread;
  const title = `Factory watchdog ${fingerprint}`;
  const prompt = schedulePrompt(title, root, !!observer);
  const wanted = wantsClock(state, queue, automations);
  const checkingStalls = queue.some((task) => {
    const run = state.runs[task.id];
    if (run)
      return (
        run.kind === "preparing" ||
        run.kind === "creating" ||
        (run.kind === "running" && !run.incident?.providerLimit)
      );
    return (
      task.intake !== "planned" &&
      task.after.every((id) => state.runs[id]?.kind === "done")
    );
  });
  const expected = {
    fingerprint,
    title,
    prompt,
    interval: clockMinutes(
      automations,
      checkingStalls ||
        Object.values(state.runs).some(
          (run) => run.kind === "done" && !fullyVerified(run),
        ),
    ),
  };
  const settled = wanted ? "installed" : "cleared";
  const resets = Object.values(state.runs).flatMap((run) => {
    const limit = run.kind !== "done" ? run.incident?.providerLimit : undefined;
    if (!limit || limit.continuation) return [];
    const due = providerResetAt(limit);
    return due > at ? [due + 60_000] : [];
  });
  // Stall checks and automations need wakes before a reset. Provider continuation still waits
  // for its own reset when the watchdog is not anchored to it.
  const wakeAt =
    resets.length && !checkingStalls && !enabledAutomations(automations).length
      ? Math.min(...resets)
      : undefined;
  try {
    await clearPreviousOwners(state, tools, save, at);
    if (state.enabled && !execute) return;
    const observed = await readSchedule(tools, observer);
    const current = registration(observed, expected, wakeAt, at);
    if (wanted) assertWritableRegistration(current, monitor);
    if (satisfied(current, wanted, monitor.wakeAt, wakeAt)) {
      await clearOwnerSchedule(state, tools, fingerprint);
      settleMonitor(monitor, settled, save);
      return;
    }
    const scheduleId =
      wanted && observed ? ownedScheduleId(observed) : undefined;
    monitor.schedule = "checking";
    monitor.pendingThread = thread;
    save();
    // SQLite intent is not a remote receipt. Always inspect, even after a successful call.
    if (
      !satisfied(
        await changeRegistration(
          tools,
          expected,
          wanted,
          wakeAt,
          observer,
          at,
          scheduleId,
        ),
        wanted,
      )
    )
      throw new WatchdogUnavailable(
        "Watchdog effect not confirmed; inspect actual schedule before another action",
      );
    monitor.wakeAt = wakeAt;
    await clearOwnerSchedule(state, tools, fingerprint);
    settleMonitor(monitor, settled, save);
  } catch (error) {
    if (monitor.schedule !== "conflict") monitor.schedule = "unknown";
    save();
    throw error;
  }
}

// The rolling hourly notification budget; delivery and the due list share it.
function notificationCapacity(
  monitor: NonNullable<State["monitor"]>,
  at: number,
) {
  return (
    monitor.notifications.filter((delivery) => at - delivery.at < 3_600_000)
      .length < 10
  );
}

/** Alert intents the connected owner's reconcile would try to deliver at `at`, whatever state the
 * watchdog schedule is in: the operator needs them most when it is broken. A held sending or
 * unknown reservation is never due, and nothing is due while the hourly budget is spent. `due`
 * names the escalation: it includes the latest reservation time, so an alert left over when the
 * budget ran out gets a fresh id once capacity returns.
 */
export function dueAlerts(state: State, at: number) {
  const monitor = state.monitor;
  if (!state.enabled || !monitor) return [];
  if (!notificationCapacity(monitor, at)) return [];
  const latest = Math.max(0, ...monitor.notifications.map((sent) => sent.at));
  return Object.entries(state.runs).flatMap(([ticket, run]) =>
    run.kind === "done"
      ? []
      : unsentAlerts(state, run).map((alert) => ({
          ticket,
          alert,
          due: `${alert.id}:${latest}`,
        })),
  );
}

/** Deliver durable alert intents only through the connected owner, reserving before sending.
 * Unknown sends stay held because Amp exposes no notification receipt lookup here.
 * @throws On failed persistence. Remote failures remain visible in durable state.
 */
export async function deliverAlerts(
  state: State,
  tools: PluginTools | undefined,
  now: () => number,
  save: () => void,
  execute = true,
) {
  if (!tools || !execute) return;
  for (const { ticket, alert } of dueAlerts(state, now())) {
    await sendNotification(
      state.monitor!,
      tools,
      {
        id: alert.id,
        title: "Factory needs diagnosis",
        body: `Ticket ${ticket.slice(0, 80)}, attempt ${alert.attempt}. ${alert.kind === "parked" ? "Repair attempt cap reached; ticket parked" : alert.kind === "spending" ? "Repeated repair spending" : "No lifecycle progress"}. Incident ${alert.episode}. Read factory status and private evidence; this alert grants no permission.`.slice(
          0,
          300,
        ),
      },
      now,
      save,
      () => {
        alert.acknowledgedAt = now();
      },
    );
  }
}
