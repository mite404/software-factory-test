import { expect, test } from "bun:test";
import type { PluginTools } from "@ampcode/plugin";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchdogFixture } from "./bookkeeping.fixture";
import {
  factoryEvents,
  factoryStatus,
  openPersistence,
  type Run,
  type State,
  type StopIncident,
  type Task,
} from "./persistence";
import { deliverAlerts, needsOrb, reconcileSchedule } from "./watchdog";

const noon = Date.parse("2026-12-23T12:00:00Z");
const minutesAgo = (minutes: number) => noon - minutes * 60_000;
const building = (stageAt: number): Run => ({
  kind: "running",
  base: "abc",
  worktree: "/TEST/worktree",
  thread: "T-worker",
  attempt: 1,
  delivery: "sent",
  stageAt,
});
const accepted: Run = {
  kind: "done",
  thread: "T-worker",
  revision: "def",
  insight: "Verified",
  stageAt: minutesAgo(5),
};
const parked: Run = {
  kind: "parked",
  thread: "T-worker",
  reason: "Attempt cap",
  repair: building(minutesAgo(5)) as Extract<Run, { kind: "running" }>,
  stageAt: minutesAgo(5),
};
const escalated = (stageAt: number): Run => ({
  kind: "blocked",
  reason: "Waiting",
  stageAt,
});
const limited = (resetAt: number): Run => ({
  ...building(minutesAgo(240)),
  incident: {
    id: "limit",
    owner: "T-owner",
    ticket: "A",
    attempt: 1,
    base: "abc",
    reason: "provider-limit",
    recovery: "wait",
    providerLimit: { message: "limit", observedAt: minutesAgo(240), resetAt },
  } as unknown as StopIncident,
});
const chained = { id: "B", brief: "PRIVATE", after: ["A"] };
const independent = { id: "B", brief: "PRIVATE", after: [] };

test.each<[string, Run, Task, boolean]>([
  ["a worker builds", building(minutesAgo(119)), chained, true],
  ["the Foreman can act", escalated(minutesAgo(29)), chained, true],
  ["the Foreman is stuck", escalated(minutesAgo(30)), chained, false],
  ["nothing moved for two hours", building(minutesAgo(120)), chained, false],
  ["the next ticket can dispatch", accepted, chained, true],
  [
    "only planned work remains",
    accepted,
    { ...chained, intake: "planned", outcome: "Public plan" },
    false,
  ],
  ["a parked ticket holds its dependents", parked, chained, false],
  ["a parked ticket leaves independent work", parked, independent, true],
  ["a provider limit has not reset", limited(noon + 1), chained, false],
  ["a provider limit just reset", limited(noon), chained, true],
])("orb lease when %s", (_case, run, next, expected) => {
  const queue = [{ id: "A", brief: "PRIVATE", after: [] }, next];
  const state: State = { enabled: true, owner: "T-owner", runs: { A: run } };
  expect(needsOrb(state, queue, noon)).toBe(expected);
  expect(needsOrb({ ...state, enabled: false }, queue, noon)).toBe(false);
});

test("planning metadata cannot drop monitoring for an existing active run", async () => {
  const state: State = { enabled: true, owner: "T-owner", runs: {} };
  const { tools } = watchdogFixture();
  const sync = () =>
    reconcileSchedule(
      "/TEST/project",
      "/TEST/git",
      state,
      [
        {
          id: "A",
          brief: "PRIVATE",
          after: [],
          intake: "planned",
          outcome: "Public plan",
        },
      ],
      tools,
      () => {},
    );
  await sync();
  expect(state.monitor?.schedule).toBe("cleared");
  state.runs.A = {
    kind: "running",
    base: "abc",
    worktree: "/TEST/worktree",
    thread: "T-worker",
    attempt: 1,
    delivery: "sent",
  };
  await sync();
  expect(state.monitor?.schedule).toBe("installed");
  state.runs.A = {
    kind: "done",
    thread: "T-worker",
    revision: "def",
    insight: "Verified",
  };
  await sync();
  expect(state.monitor?.schedule).toBe("cleared");
});

test("F045 repair: the owned watchdog retimes 30 to 1 to 30 without creating another schedule", async () => {
  const state: State = { enabled: true, owner: "T-owner", runs: {} };
  const fixture = watchdogFixture();
  const { tools } = fixture;
  const sync = () =>
    reconcileSchedule(
      "/TEST/project",
      "/TEST/git",
      state,
      [{ id: "A", brief: "Private", after: [] }],
      tools,
      () => {},
    );
  const blocked = { kind: "blocked", reason: "Waiting" } as const;
  state.runs.A = blocked;
  await sync();
  const id = fixture.schedules.get("T-owner")!.id;
  expect(typeof id).toBe("string");
  const expectPeriod = async (period: number) => {
    expect(fixture.schedules.size).toBe(1);
    expect(await tools.call("amp.get_schedule", {})).toMatchObject({
      id,
      trigger: {
        schedule: `DTSTART:19700101T000000Z\nRRULE:FREQ=MINUTELY;INTERVAL=${period}`,
      },
    });
  };
  await expectPeriod(30);
  state.runs.A = {
    kind: "running",
    base: "abc",
    worktree: "/TEST/worktree",
    thread: "T-worker",
    attempt: 1,
    delivery: "sent",
  };
  await sync();
  await expectPeriod(1);
  state.runs.A = blocked;
  await sync();
  await expectPeriod(30);
});

test("the watchdog stops once a parked ticket is announced and returns on resume or independent work", async () => {
  const state: State = {
    enabled: true,
    owner: "T-owner",
    runs: { A: building(1000) },
  };
  const { tools, schedules } = watchdogFixture();
  const sync = (next = chained) =>
    reconcileSchedule(
      "/TEST/project",
      "/TEST/git",
      state,
      [{ id: "A", brief: "PRIVATE", after: [] }, next],
      tools,
      () => {},
    );
  await sync();
  const told = {
    id: "alert",
    kind: "parked" as const,
    episode: "stop",
    attempt: 4,
    intendedAt: 1000,
  };
  const timing = { episode: "stop", progressAt: 1000, attempt: 4 };
  state.runs.A = { ...parked, watchdog: { ...timing, alerts: [told] } };
  await sync();
  expect(schedules.size).toBe(1);
  state.runs.A = {
    ...parked,
    watchdog: { ...timing, alerts: [{ ...told, acknowledgedAt: 1000 }] },
  };
  await sync();
  expect(schedules.size).toBe(0);
  await sync(independent);
  expect(schedules.size).toBe(1);
  await sync();
  expect(schedules.size).toBe(0);
  state.runs.A = building(2000);
  await sync();
  expect(schedules.get("T-owner")).toMatchObject({ enabled: true });
});

test.each([
  ["last-run-failed", true],
  ["user", false],
])(
  "a schedule disabled for %s is restored: %s",
  async (disabledReason, restored) => {
    const state: State = {
      enabled: true,
      owner: "T-owner",
      runs: { A: building(1000) },
    };
    const { tools, schedules } = watchdogFixture();
    const sync = () =>
      reconcileSchedule(
        "/TEST/project",
        "/TEST/git",
        state,
        [{ id: "A", brief: "PRIVATE", after: [] }],
        tools,
        () => {},
      );
    await sync();
    const installed = schedules.get("T-owner")!;
    schedules.set("T-owner", { ...installed, enabled: false, disabledReason });
    const outcome = await sync().catch(String);
    expect(schedules.get("T-owner")).toMatchObject({
      id: installed.id,
      enabled: restored,
    });
    if (restored) expect(state.monitor?.schedule).toBe("installed");
    else expect(outcome).toMatch(/drifted/);
  },
);

test("owned schedule converges after lost create/clear acknowledgments and preserves conflicts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-schedule-"));
  const storage = openPersistence(directory, []);
  const state: State = { enabled: true, owner: "T-owner", runs: {} };
  let actual: Record<string, unknown> | null = null;
  let creates = 0;
  let clears = 0;
  let readsUnavailable = false;
  let loseInspection = false;
  const fixture = watchdogFixture();
  const tools: PluginTools = {
    async call(name, input) {
      if (name === "amp.get_schedule") {
        if (readsUnavailable) throw new Error("Disconnected inspection");
        return JSON.stringify(actual);
      }
      if (name === "amp.set_schedule") {
        creates++;
        actual = (await fixture.tools.call(name, input)) as Record<
          string,
          unknown
        >;
        if (loseInspection) readsUnavailable = true;
        throw new Error("Lost create acknowledgment");
      }
      if (name === "amp.clear_schedule") {
        clears++;
        await fixture.tools.call(name, input);
        actual = null;
        if (loseInspection) readsUnavailable = true;
        throw new Error("Lost clear acknowledgment");
      }
      throw new Error(`Unexpected ${name}`);
    },
  };
  const save = () => storage.commit(state, "factory", "fixture", "");
  const sync = (root = "/TEST/factory") =>
    reconcileSchedule(
      root,
      directory,
      state,
      [{ id: "A", brief: "PRIVATE", after: [] }],
      tools,
      save,
    );
  try {
    await sync();
    expect(actual).toMatchObject({
      trigger: {
        schedule: "DTSTART:19700101T000000Z\nRRULE:FREQ=MINUTELY;INTERVAL=1",
      },
      runMode: "existing",
      enabled: true,
    });
    expect(JSON.stringify(actual)).not.toContain("PRIVATE");
    expect(factoryStatus(directory).monitor?.schedule).toBe("installed");
    await sync();
    expect(creates).toBe(1);
    expect(await sync("/TEST/second-root").catch(String)).toMatch(
      /fingerprint/,
    );
    expect(factoryStatus(directory).monitor?.schedule).toBe("conflict");
    const other: State = { enabled: true, owner: "T-owner", runs: {} };
    expect(
      await reconcileSchedule(
        "/TEST/second-root",
        directory,
        other,
        [{ id: "B", brief: "PRIVATE", after: [] }],
        tools,
        () => {},
      ).catch(String),
    ).toMatch(/second factory root/);
    expect(other.monitor?.schedule).toBe("conflict");
    expect(creates).toBe(1);
    fixture.schedules.delete("T-owner");
    actual = null;
    loseInspection = true;
    expect(await sync().catch(String)).toMatch(/inspection/);
    expect(creates).toBe(2);
    expect(await sync().catch(String)).toMatch(/inspection/);
    expect(factoryStatus(directory).monitor?.schedule).toBe("unknown");
    expect(creates).toBe(2);
    readsUnavailable = false;
    await sync();
    expect(creates).toBe(2);
    state.enabled = false;
    expect(await sync().catch(String)).toMatch(/inspection/);
    expect(factoryStatus(directory).monitor?.schedule).toBe("unknown");
    readsUnavailable = false;
    await sync();
    expect(actual).toBeNull();
    expect(clears).toBe(1);
    expect(factoryStatus(directory).monitor?.schedule).toBe("cleared");
    actual = { title: "Unrelated reminder", prompt: "Keep me" };
    await sync();
    expect(actual).toEqual({ title: "Unrelated reminder", prompt: "Keep me" });
    expect(clears).toBe(1);
    expect(factoryStatus(directory).monitor?.schedule).toBe("cleared");
  } finally {
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["absent", "unreadable", "uncleared"])(
  "handoff cleanup converges without unchanged writes for %s",
  async (fault) => {
    const directory = await mkdtemp(join(tmpdir(), "factory-cleanup-"));
    const storage = openPersistence(directory, []);
    const state: State = { enabled: true, owner: "T-old", runs: {} };
    const old = watchdogFixture("T-old");
    const next = watchdogFixture("T-new", old.schedules);
    let blocked = true;
    const tools: PluginTools = {
      async call(name, input) {
        if (blocked && input.thread === "T-old") {
          if (fault === "unreadable") throw new Error("Old thread unavailable");
          if (fault === "uncleared" && name === "amp.clear_schedule")
            return { deleted: true };
        }
        return next.tools.call(name, input);
      },
    };
    const sync = (connected: PluginTools) =>
      reconcileSchedule(
        "/TEST/factory",
        directory,
        state,
        [{ id: "A", brief: "PRIVATE", after: [] }],
        connected,
        () => storage.commit(state, "factory", "fixture-cleanup", ""),
      );
    try {
      await sync(old.tools);
      state.owner = "T-new";
      state.foreman = {
        notes: [],
        handoffs: [
          {
            at: 1,
            from: "T-old",
            to: "T-new",
            decision: "Take over",
            clear: "pending",
          },
        ],
      };
      if (fault === "absent") old.schedules.delete("T-old");
      await sync(tools);
      expect(state.monitor?.schedule).toBe("installed");
      expect(state.foreman.handoffs[0]?.clear).toBe(
        fault === "absent" ? "cleared" : "unreachable",
      );
      if (fault === "unreadable") {
        // Legacy unreachable handoffs can lack an alert reservation.
        state.monitor!.notifications = [];
        storage.commit(state, "factory", "fixture-legacy-alert", "");
      }
      const events = factoryEvents(directory);
      const bytes = await readFile(join(directory, "state.sqlite"));
      await sync(tools);
      expect(factoryEvents(directory)).toEqual(events);
      expect(await readFile(join(directory, "state.sqlite"))).toEqual(bytes);
      expect(next.notifications).toHaveLength(fault === "absent" ? 0 : 1);
      blocked = false;
      await sync(tools);
      expect(state.foreman.handoffs[0]?.clear).toBe("cleared");
      expect(state.foreman.handoffs[0]?.problem).toBeUndefined();
      expect([...old.schedules.keys()]).toEqual(["T-new"]);
      const settled = factoryEvents(directory);
      await sync(tools);
      expect(factoryEvents(directory)).toEqual(settled);
    } finally {
      storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.each([
  { patch: { prompt: "Updated wording" }, healthy: true },
  {
    patch: {
      trigger: {
        schedule: "DTSTART:20261114T143900Z\r\nRRULE:INTERVAL=1;FREQ=MINUTELY",
      },
    },
    healthy: true,
  },
  {
    patch: { trigger: { schedule: "RRULE:FREQ=MINUTELY;INTERVAL=31" } },
    healthy: false,
  },
  { patch: { runMode: "fresh" }, healthy: false },
  { patch: { enabled: false }, healthy: false },
])(
  "fingerprint retains ownership across normalization and drift: %j",
  async ({ patch, healthy }) => {
    const state: State = { enabled: true, owner: "T-owner", runs: {} };
    const fixture = watchdogFixture();
    let drift = false;
    const effects: string[] = [];
    const tools: PluginTools = {
      async call(name, input) {
        const result = await fixture.tools.call(name, input);
        if (name === "amp.get_schedule")
          return drift && result
            ? {
                ...(result as object),
                title: state.monitor!.fingerprint,
                ...patch,
              }
            : result;
        effects.push(name);
        return result;
      },
    };
    const sync = () =>
      reconcileSchedule(
        "/TEST/arbitrary-project",
        "/TEST/git",
        state,
        [{ id: "A", brief: "PRIVATE", after: [] }],
        tools,
        () => {},
      );
    await sync();
    const installed = (await fixture.tools.call("amp.get_schedule", {})) as {
      prompt: string;
    };
    expect(installed.prompt).toContain("Never blindly resume");
    expect(installed.prompt).not.toContain(
      "/TEST/arbitrary-project/factory/config/agents/foreman/agent.md",
    );
    drift = true;
    if (healthy) {
      await sync();
      expect(state.monitor?.schedule).toBe("installed");
    } else {
      expect(await sync().catch(String)).toMatch(/drifted/);
      expect(state.monitor?.schedule).toBe("unknown");
    }
    state.enabled = false;
    await sync();
    expect(state.monitor?.schedule).toBe("cleared");
    expect(await fixture.tools.call("amp.get_schedule", {})).toBeNull();
    expect(effects).toEqual(["amp.set_schedule", "amp.clear_schedule"]);
  },
);

test.each([false, true])(
  "provider anchor converges after failed set or TZID normalization (%s)",
  async (normalize) => {
    const at = Date.parse("2026-11-14T17:19:00Z");
    const state: State = { enabled: true, owner: "T-owner", runs: {} };
    const fixture = watchdogFixture();
    let fail = false;
    let sets = 0;
    const tools: PluginTools = {
      async call(name, input) {
        if (name === "amp.set_schedule" || name === "amp.update_schedule") {
          sets++;
          if (fail) {
            fail = false;
            throw new Error("Transient set failure before effect");
          }
        }
        const result = await fixture.tools.call(name, input);
        if (normalize && result && name === "amp.get_schedule") {
          const value = structuredClone(result) as {
            trigger: { schedule: string };
          };
          value.trigger.schedule = value.trigger.schedule
            .replace(
              "DTSTART:20261114T190100Z",
              "DTSTART;TZID=America/New_York:20261114T140100",
            )
            .replaceAll("\n", "\r\n");
          return value;
        }
        return result;
      },
    };
    const sync = (time = at) =>
      reconcileSchedule(
        "/TEST/project",
        "/TEST/git",
        state,
        [{ id: "A", brief: "Private", after: [] }],
        tools,
        () => {},
        true,
        "T-owner",
        time,
      );
    await sync();
    state.runs.A = {
      kind: "running",
      base: "abc",
      worktree: "/TEST/worktree",
      thread: "T-worker",
      attempt: 1,
      delivery: "sent",
      incident: {
        id: "limit",
        ticket: "A",
        owner: "T-owner",
        base: "abc",
        attempt: 1,
        reason: "provider-limit",
        recovery: "wait",
        delivery: "sent",
        providerLimit: {
          thread: "T-worker",
          message: "Private",
          observedAt: at,
          resetAt: Date.parse("2026-11-14T19:00:00Z"),
        },
      },
    };
    if (!normalize) {
      fail = true;
      expect(await sync().catch(String)).toMatch(/not confirmed/);
    }
    await sync();
    expect(state.monitor?.schedule).toBe("installed");
    expect(state.monitor?.wakeAt).toBe(Date.parse("2026-11-14T19:01:00Z"));
    const count = sets;
    await sync();
    expect(sets).toBe(count);
    await sync(Date.parse("2026-11-14T19:11:00Z"));
    expect(state.monitor?.schedule).toBe("installed");
    expect(state.monitor?.wakeAt).toBeUndefined();
    expect(await fixture.tools.call("amp.get_schedule", {})).toMatchObject({
      trigger: {
        schedule: "DTSTART:19700101T000000Z\nRRULE:FREQ=MINUTELY;INTERVAL=30",
      },
    });
  },
);

test.each(["sent", "sending", "unknown"] as const)(
  "parked alert delivery stays held across reopen after %s",
  async (outcome) => {
    const directory = await mkdtemp(join(tmpdir(), "factory-parked-alert-"));
    let storage = openPersistence(directory, []);
    const state: State = {
      enabled: true,
      owner: "T-owner",
      monitor: {
        fingerprint: "TEST",
        schedule: "installed",
        notifications:
          outcome === "sending"
            ? [{ id: "park-alert", at: 1000, outcome }]
            : [],
      },
      runs: {
        A: {
          kind: "parked",
          thread: "T-worker",
          reason: "PRIVATE-REPORT-PATH",
          repair: {
            kind: "running",
            base: "base",
            worktree: "/PRIVATE",
            thread: "T-worker",
            attempt: 4,
            delivery: "sent",
          },
          incident: {
            id: "park-incident",
            ticket: "A",
            owner: "T-owner",
            base: "base",
            attempt: 4,
            reason: "verification-rejected",
            recovery: "resume",
            delivery: "sent",
          },
          watchdog: {
            episode: "park-incident",
            progressAt: 1000,
            attempt: 4,
            alerts: [
              {
                id: "park-alert",
                kind: "parked",
                episode: "park-incident",
                attempt: 4,
                intendedAt: 1000,
              },
            ],
          },
        },
      },
    };
    const fixture = watchdogFixture();
    const tools: PluginTools = {
      async call(name, input) {
        expect(factoryStatus(directory).monitor!.notifications).toEqual([
          { id: "park-alert", at: 1000, outcome: "sending" },
        ]);
        await fixture.tools.call(name, input);
        if (outcome === "unknown") throw new Error("Lost acknowledgment");
        return {};
      },
    };
    const save = () => storage.commit(state, "factory", "alert-delivery", "");
    try {
      save();
      await deliverAlerts(state, tools, () => 1000, save);
      expect(state.monitor!.notifications).toEqual([
        { id: "park-alert", at: 1000, outcome },
      ]);
      expect(fixture.notifications).toHaveLength(outcome === "sending" ? 0 : 1);
      if (outcome !== "sending")
        expect(fixture.notifications[0]).toEqual({
          title: "Factory needs diagnosis",
          body: "Ticket A, attempt 4. Repair attempt cap reached; ticket parked. Incident park-incident. Read factory status and private evidence; this alert grants no permission.",
        });
      storage.close();
      storage = openPersistence(directory, []);
      Object.assign(state, storage.state);
      const events = factoryEvents(directory);
      await deliverAlerts(state, tools, () => 2000, save);
      expect(factoryEvents(directory)).toEqual(events);
      expect(fixture.notifications).toHaveLength(outcome === "sending" ? 0 : 1);
      expect(state.runs.A!.watchdog!.alerts[0]!.acknowledgedAt).toBe(
        outcome === "sent" ? 1000 : undefined,
      );
    } finally {
      storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("alert reservations survive reopen, bound a rolling hour and never retry unknown sends", async () => {
  const directory = await mkdtemp(join(tmpdir(), "factory-alerts-"));
  let at = 1000;
  let storage = openPersistence(directory, [], () => at);
  const state = storage.state;
  state.enabled = true;
  state.owner = "T-owner";
  state.monitor = {
    fingerprint: "TEST",
    schedule: "installed",
    notifications: [],
  };
  state.runs.A = {
    kind: "blocked",
    reason: "PRIVATE",
    thread: "T-worker",
    watchdog: {
      episode: "incident-1",
      progressAt: 0,
      attempt: 6,
      alerts: Array.from({ length: 12 }, (_, id) => ({
        id: `alert-${id}`,
        kind: id === 1 ? "spending" : "unresolved",
        episode: "incident-1",
        attempt: 6,
        intendedAt: 0,
      })),
    },
  };
  const fixture = watchdogFixture();
  const sent = fixture.notifications;
  const tools: PluginTools = {
    async call(name, input) {
      expect(name).toBe("amp.notify_user");
      await fixture.tools.call(name, input);
      expect(factoryStatus(directory).monitor?.notifications.at(-1)).toEqual({
        id: `alert-${sent.length - 1}`,
        at,
        outcome: "sending",
      });
      if (sent.length === 1) throw new Error("Lost acknowledgment");
      return {};
    },
  };
  const save = () => storage.commit(state, "factory", "fixture", "");
  try {
    await deliverAlerts(state, tools, () => at, save);
    expect(sent).toHaveLength(10);
    expect(sent[1]).toMatchObject({
      body: "Ticket A, attempt 6. Repeated repair spending. Incident incident-1. Read factory status and private evidence; this alert grants no permission.",
    });
    expect(JSON.stringify(sent)).not.toContain("PRIVATE");
    expect(state.monitor.notifications[0]?.outcome).toBe("unknown");
    expect(state.runs.A.watchdog!.alerts[0]?.acknowledgedAt).toBeUndefined();
    expect(state.runs.A.watchdog!.alerts[1]?.acknowledgedAt).toBe(1000);
    storage.close();
    storage = openPersistence(directory, [], () => at);
    Object.assign(state, storage.state);
    at = 3_600_999;
    await deliverAlerts(state, tools, () => at, save);
    expect(sent).toHaveLength(10);
    at++;
    await deliverAlerts(state, tools, () => at, save);
    expect(sent).toHaveLength(12);
    await deliverAlerts(state, tools, () => at, save);
    expect(sent).toHaveLength(12);
    expect(factoryStatus(directory).monitor?.notifications).toHaveLength(12);
    expect(
      factoryStatus(directory).runs.A!.watchdog!.alerts.filter(
        (alert) => alert.acknowledgedAt !== undefined,
      ),
    ).toHaveLength(11);
    state.runs["L".repeat(500)] = {
      ...state.runs.A,
      watchdog: {
        ...state.runs.A.watchdog!,
        alerts: [
          {
            ...state.runs.A.watchdog!.alerts[0]!,
            id: "alert-12",
          },
        ],
      },
    };
    await deliverAlerts(state, tools, () => at, save);
    expect(sent).toHaveLength(13);
    expect(String(sent[12]!.title).length).toBeLessThanOrEqual(100);
    expect(String(sent[12]!.body).length).toBeLessThanOrEqual(300);
    expect(sent[12]!.body).toContain("attempt 6");
    expect(sent[12]!.body).toContain("Incident incident-1");
  } finally {
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});
