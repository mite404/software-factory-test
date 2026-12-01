# remote-monitoring-ticket1

## Status

- Goal: retain coordinator-owned CI and review coverage for every authorized published revision.
- Initial priority: P0 when publication is enabled
- Effort: Large
- Risk: elevated; a successful push without monitoring must not appear fully verified.
- Depends on: F12 capabilities, F15 scheduled gates, and serialized native integration.
- Planned at: `e0ceef3f29e5884c0700be855edb9f28084966a4`, 2026-11-13.
- Local path: `docs/feats/done/remote-monitoring-ticket1.md`
- Backlog: F18. Implementation merged in [PR #117][delivery-pr]. Production publication remains
  unauthorized. The operator approved an isolated trial in `mite404/test` and removed live
  comment delivery from acceptance.

## Why this matters

A disconnected worker cannot own delivery monitoring. Losing subscription registration after a
successful push must leave a recoverable monitoring gap, not trigger another push or worker.

## Current state

`factory/native.ts` currently requires publishing and external tickets to stay disabled.
`factory/plugin.ts` observes native thread activity, not remote CI or PR reviews. Coordinator
instructions currently register follow-ups manually; durable product monitoring is absent.
PRD R7 and AC37-AC40 define the missing contract.

## Approach

Record authorized delivery and its original implementation owner before requesting native event
coverage. Persist subscription identity separately from delivery success. Reconcile remote truth
after ambiguous registration and events, then return actionable failures to the same worker.

## Scope

- In: durable delivery and monitoring records, supported subscription adapter, recovery, and tests.
- In: exact-revision repair routing and public status that distinguishes unavailable monitoring.
- Out: worker-side hooks, polling agents, new hosting, remote provisioning, or permission changes.
- Allowed edits: `factory/` and the definition schema paths accepted by F12.
- Use disposable remotes for integration tests. Live permission covers only the isolated trial,
  not production publication or monitoring.

## Steps

1. **Bind supported delivery identities**. Discover capabilities and correlate ticket, owner, and
   checks.
2. **Persist independent monitoring outcomes**. Reconcile CI and PR coverage separately from
   publication.
3. **Reconcile current remote truth**. Deduplicate missed and out-of-order events against actual
   state.
4. **Repair with original owner**. Route actionable findings and rerun gates on the new revision.

## Test plan

- Use real disposable Git remotes with a controlled external subscription and check boundary.
- Push successfully, fail registration, restart, and recover without duplicate publication.
- Deliver terminal CI before registration recovery; do not resubscribe endlessly.
- Cover CI and PR comments separately; direct commits must not require creating a PR.
- Disconnect the worker and remove its hooks; coordinator coverage remains intact.
- Duplicate and reorder events and check attempts; stale success cannot approve a newer repair.
- Keep repository CI credential-free and retain the unchanged local-only execution path.
- Run full gates and required cold review on the exact integration candidate.

### Disposable PR trial

The Amp CI subscription delivered the exact-head event for [trial PR #4][trial-pr]. The GitHub
reader matched the successful check attempt in [run 46511769224][trial-run]. The PR subscription
delivered a ready-for-review event. It did not record delivery of the top-level test comments.
Live comment delivery and a Desktop notification are not acceptance requirements.

The isolated candidate plugin recorded PR #4 using the existing Amp GitHub connection. After
reloading the plugin, native reconciliation reopened the same SQLite state and retained check
`142176697011`, attempt 1, and PR watch `ddf61876-f19b-4db5-9a14-ce43d8578346`. SQLite showed one
publication confirmation and one monitoring update. Amp listed one PR watch and no replacement
CI watch. The coordinator remained disabled for dispatch throughout.

In a second isolated database, the plugin saw an injected PR-watch registration failure after
confirming the same publication. It recorded coverage as unavailable. After plugin reload with
the fault removed, reconciliation found the existing watch through Amp and retained the original
publication and CI check. The fixture denied subscription writes in both phases.

These trials did not restart the orb or cause a real GitHub registration failure. Formal owner
review and same-worker repair are exercised locally. The PR author could not request changes on
their own PR, so live review-to-repair was not exercised.

[trial-pr]: https://github.com/mite404/test/pull/4
[trial-run]: https://github.com/mite404/test/actions/runs/46511769224

### Cold-review fixes

The candidate binds publication and merge evidence to the configured GitHub repository and exact
PR head. A merged PR uses terminal CI and review evidence instead of requiring a live watch.
Handoff retains terminal proof. Connected reconciliation refreshes open publication evidence
before dispatching dependents and retries a blocked setup by ID without resuming a paused watch.

The final candidate passed cold review, 708 local tests, and the exact-head GitHub `quality`
check before [PR #117][delivery-pr] merged. The disposable trial above records which restart
paths ran against the real Amp connection; production rollout was not part of that proof.

[delivery-pr]: https://github.com/mite404/software-factory-test/pull/117

## Why this approach?

Delivery and monitoring fail independently. Separate durable outcomes preserve the published commit
while making the monitoring gap visible; reconciliation avoids repeating an uncertain side effect.

## Files You'll Touch

| Path | Role | Contains | Edit or Read |
| --- | --- | --- | --- |
| `factory/persistence.ts` | Durable boundary | Transition records | Edit |
| `factory/native.ts` | Coordinator | Acceptance and original-owner repair | Edit |
| `factory/plugin.ts` | Native adapter | Supported event and tool boundary | Edit |
| `factory/dashboard.ts` | Read-only status | Curated durable projection | Edit |
| `factory/persistence.test.ts` | Storage proof | Restart and atomic records | Edit |
| `factory/native.test.ts` | Lifecycle proof | Revision and repair ownership | Edit |
| `factory/plugin.test.ts` | Adapter proof | Subscription recovery and events | Edit |
| `factory/dashboard.test.ts` | Disclosure proof | Missing and stale monitoring | Edit |
| `factory/README.md` | Operator contract | Permissions and monitoring gaps | Edit |
| `.github/workflows/` | CI boundary | Credential-free repository checks | Read |

Build delivery identity and durable outcomes first, then adapter reconciliation and repair routing.
Re-scope exact definition paths after F12.
Reuse supported subscriptions rather than another watcher.

## Initial state / preflight

Implementation checks have not run for this ticket. Publication remains disabled. Before dispatch,
inspect supported subscription parameters and recovery reads through the accepted F12 capability.

| Command | Expected result / action |
| --- | --- |
| `git rev-parse HEAD` | Record dispatch SHA and explain prerequisite drift. |
| `git status --short` | Preserve and account for existing edits. |
| `git diff --stat e0ceef3..HEAD -- factory/ .github/` | Revalidate prerequisite changes. |
| `git diff -- factory/ .github/` | No unexplained unstaged implementation edits. |
| `git diff --cached -- factory/ .github/` | No unexplained staged implementation edits. |
| `bun --version` | Record toolchain version. |
| `bun install --frozen-lockfile` | Prepare the exact worktree. |
| `bash factory/checks.sh full` | Baseline full gates pass; otherwise return the blocker. |
| `git diff --check` | No whitespace errors. |

## Done when

- [x] AC37-AC40 refusal and recovery paths pass without worker-owned monitoring.
- [x] Published work remains distinguishable from fully verified work across restart.
- [x] Repairs retain the owner and require fresh exact-revision coverage and full gates.
- [x] No local-only permission changes or duplicate external side effects occur.
- [x] Full gates and cold review pass; live remote proof is reported separately if unauthorized.
