import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import {
  ampSubscriptions,
  publicActionsCI,
  publicPullReview,
  reconcilePublication,
  type Publication,
} from "./remote-monitoring";

const revision = "54deef1f5c98d4b96da4b8ba2de64f734aa8d52d";
const coordinator = "T-01a1ff1b-50f1-7205-a03f-5568866d9e48" as const;
const repository = "mite404/software-factory-test";

test("only a current maintainer change request becomes a repair finding", async () => {
  const other = "a".repeat(40);
  let head = revision;
  let merged = false;
  let closed = false;
  const change = {
    id: 81,
    state: "CHANGES_REQUESTED",
    commit_id: revision,
    author_association: "OWNER",
    user: { id: 42 },
  };
  const reviews = [
    { ...change, commit_id: other },
    { ...change, id: 82, author_association: "NONE" },
  ];
  const read = publicPullReview(repository, async (url) =>
    Response.json(
      url.pathname.endsWith("/reviews")
        ? reviews
        : {
            head: { sha: head },
            state: merged || closed ? "closed" : "open",
            merged,
          },
    ),
  );
  expect(await read(116)).toEqual({ revision, finding: null });
  reviews.push({ ...change, id: 83 });
  expect(await read(116)).toEqual({ revision, finding: "83" });
  reviews.push({ ...change, id: 84, state: "COMMENTED" });
  expect((await read(116)).finding).toBe("83");
  reviews.push({ ...change, id: 85, state: "APPROVED" });
  expect((await read(116)).finding).toBeNull();
  head = other;
  expect(await read(116)).toEqual({ revision: other, finding: "81" });
  closed = true;
  expect(await read(116)).toEqual({
    revision: other,
    finding: null,
    prState: "closed-unmerged",
  });
  merged = true;
  await rejects(read(116), /open PR head/);
  expect(await read(116, true)).toEqual({ revision: other, finding: "81" });
});

test("Amp coverage reuses an exact active watch and does not replace a paused watch", async () => {
  const adapter = ampSubscriptions(repository);
  const target = { kind: "ci", revision, coordinator, branch: "main" } as const;
  const watch = {
    subscription_id: "2f3032c6-0dee-4fa5-83e9-1739af8f561f",
    repository,
    thread: coordinator,
    filter_kind: "ci",
    commit_sha: revision,
    branch: "main",
    ci_event: "workflow_run",
    automatic: true,
    enabled: true,
    waiting_for_reopen: false,
    blocked_reason: null,
    expires_at: null,
  };
  let subscriptions: unknown[] = [{ ...watch, workflow: "Only one workflow" }];
  const creates: unknown[] = [];
  const tools = {
    async call(name: string, input: Record<string, unknown>) {
      if (name === "amp.list_github_subscriptions") return { subscriptions };
      creates.push(input);
      return {};
    },
  };
  expect(await adapter.subscription(target, tools)).toBeNull();
  await adapter.subscribe(target, tools);
  expect(creates).toEqual([
    {
      title: `CI for ${revision.slice(0, 7)}`,
      repository,
      filter_kind: "ci",
      commit_sha: revision,
      destination: "this-thread",
      thread: coordinator,
    },
  ]);
  subscriptions = [watch];
  expect(await adapter.subscription(target, tools)).toBe(watch.subscription_id);
  subscriptions = [{ ...watch, enabled: false }];
  await rejects(adapter.subscription(target, tools), /active/);
});

test.each([false, true])(
  "PR coverage recovers a lost registration reply (blocked setup: %s)",
  async (blocked) => {
    const publication: Publication = {
      repository,
      coordinator,
      revision,
      branch: "main",
      attempt: 1,
      worker: coordinator,
      ci: { available: false, coverage: { status: "unavailable" } },
      review: {
        pr: 116,
        available: false,
        coverage: { status: "unavailable" },
      },
    };
    const watch = {
      subscription_id: "df562f10-baa0-42f7-baf1-f73c700a99c1",
      repository,
      thread: coordinator,
      filter_kind: "pr-comments",
      pr_number: 116,
      enabled: true,
      waiting_for_reopen: false,
      blocked_reason: null,
      expires_at: null,
    };
    const subscriptions: unknown[] = [{ ...watch, pr_number: 115 }];
    const creates: unknown[] = [];
    const tools = {
      async call(name: string, input: Record<string, unknown>) {
        if (name === "amp.list_github_subscriptions") return { subscriptions };
        if (name === "amp.update_github_subscription") {
          expect(input).toEqual({
            subscription_id: watch.subscription_id,
            enabled: true,
          });
          subscriptions[1] = watch;
          return {};
        }
        creates.push(input);
        subscriptions.push({
          ...watch,
          blocked_reason: blocked ? "setup failed" : null,
        });
        throw new Error("Connection closed after registration");
      },
    };
    const adapter = () => ({
      repository,
      ...ampSubscriptions(repository),
      async ci() {
        return {
          revision,
          required: ["quality"],
          checks: [
            {
              name: "quality",
              id: "123",
              attempt: 1,
              status: "passed" as const,
            },
          ],
        };
      },
    });
    const first = await reconcilePublication(adapter(), publication, tools);
    expect(first.review?.coverage).toEqual({ status: "unavailable" });
    const recovered = await reconcilePublication(adapter(), first, tools);
    expect(recovered.review?.coverage).toEqual({
      status: "watching",
      subscription: watch.subscription_id,
    });
    expect(recovered.review?.available).toBe(false);
    expect(creates).toEqual([
      {
        repository,
        thread: coordinator,
        filter_kind: "pr-comments",
        destination: "this-thread",
        pr_number: 116,
        title: "PR #116 comments and reviews",
      },
    ]);
  },
);

const run = { id: 44691181329, run_attempt: 2, head_sha: revision };
const job = {
  id: 136137603042,
  name: "quality",
  run_id: run.id,
  run_attempt: 2,
  head_sha: revision,
  status: "completed",
  conclusion: "success",
  check_run_url:
    "https://api.github.com/repos/mite404/software-factory-test/check-runs/136137603042",
};

test("public Actions evidence verifies only the current exact-commit attempt", async () => {
  let jobs = [job];
  let latest = run;
  const ci = publicActionsCI(
    "mite404/software-factory-test",
    { workflow: "ci.yml", required: ["quality"] },
    async (url) => {
      if (url.pathname.endsWith("/workflows/ci.yml/runs"))
        return Response.json({ total_count: 1, workflow_runs: [run] });
      if (url.pathname.endsWith(`/runs/${run.id}/attempts/2/jobs`))
        return Response.json({ total_count: jobs.length, jobs });
      if (url.pathname.endsWith(`/runs/${run.id}`))
        return Response.json(latest);
      return new Response(null, { status: 404 });
    },
  );
  expect(await ci(revision)).toEqual({
    revision,
    required: ["quality"],
    checks: [
      { name: "quality", id: "136137603042", attempt: 2, status: "passed" },
    ],
  });
  jobs = [{ ...job, id: 136137083385, run_attempt: 1 }];
  await rejects(ci(revision), /exact run attempt/);
  jobs = [];
  expect((await ci(revision)).checks).toEqual([]);
  jobs = [{ ...job, conclusion: "cancelled" }];
  expect((await ci(revision)).checks[0]).toMatchObject({
    status: "failed",
    disposition: "cancelled",
  });
  latest = { ...run, run_attempt: 3 };
  await rejects(ci(revision), /attempt changed/);
});
