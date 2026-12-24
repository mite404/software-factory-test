# Architecture Decision Records

Factory decisions and trade-offs, oldest first. Preserve each record; append a dated amendment or
a new superseding record when a decision changes. Accepted means chosen, not implemented. Add dated
implementation commit links when verified code lands; never infer implementation from a docs commit.
ADR-001 to ADR-016 were recorded on 2026-11-13 from the factory discussion and trials. ADR-017 to
ADR-019 were recorded on 2026-12-24 from pull requests #125 to #128, the factory README and the
operator's earlier instructions.

## ADR-001 - One execution thread owns one ticket

2026-11-13 - Accepted. Native factory implementation pending.
Keep implementation, debugging, review, and verification together until a ticket settles. Rejections
return to the same worker. Rejected: one ever-growing implementation thread or a new thread on every
retry. This preserves local debugging context but requires durable ticket-to-thread ownership.

2026-12-24 - Implemented in part
([`11e6081`](https://github.com/mite404/software-factory-test/commit/11e6081),
[`9b33d81`](https://github.com/mite404/software-factory-test/commit/9b33d81)). Corrections return to
the saved worker thread and worktree. Review differs from the text above: it runs in a separate cold
thread. Executor reconnection and cross-orb ownership are not proven.

## ADR-002 - The stronger orchestrator owns discovery and stories

2026-11-13 - Accepted. Production role configuration pending.
Use the higher-quality or higher-effort orchestrator for discovery, evidence assessment, stories,
and ticket authoring; workers implement bounded briefs. Thin means bounded coordination context,
not weak reasoning. Rejected: making cheap workers the default product planners. The cost is more
expensive discovery turns; improved output quality still needs measurement.

## ADR-003 - Events advance work; schedules recover it

2026-11-13 - Accepted. Native event-driven dispatch pending.
Programmatic completion events and durable state drive dispatch. Scheduled reconciliation recovers
missed progress; it is not the main loop. Rejected: reminder threads and model-interpreted capacity
or duplicate checks. The cost is explicit state transitions and remote-creation reconciliation.
No schedule or missing configuration silently grants permission to discover new work.

2026-12-24 - Implemented in part
([`11e6081`](https://github.com/mite404/software-factory-test/commit/11e6081),
[`8475d2e`](https://github.com/mite404/software-factory-test/commit/8475d2e)). Thread state changes
and the owner's turns trigger reconciliation, and an owned Amp schedule backs them up. The schedule
wakes every minute while work can start or needs stall checks, so it is more than a rare fallback.
Schedule changes, operator alerts and some thread creation wait for a connected owner turn. Waking a
sleeping orb and real alert delivery are not proven live.

## ADR-004 - Durable records carry context between tickets

2026-11-13 - Accepted. Automatic insight routing pending.
Pass ticket records, relevant PRD sections, dependency results, and scoped evidence references.
Keep full logs outside coordinator context. Rejected: copying transcripts into each worker, which
accumulates unrelated history. The cost is maintaining accurate summaries and routing verified
discoveries to affected workers.

## ADR-005 - Acceptance belongs to a verified revision

2026-11-13 - Accepted. Native acceptance integration pending.
Require revision-bound acceptance evidence before completion. Reject `agent.end` and final prose as
proof: `action-checks.ts` can request continuation, and plugin handler order is undefined. This adds
verification bookkeeping but prevents stale or unfinished work from releasing dependent tickets.

2026-12-24 - Implemented
([`9b33d81`](https://github.com/mite404/software-factory-test/commit/9b33d81),
[`20f25b2`](https://github.com/mite404/software-factory-test/commit/20f25b2)). Native acceptance
needs intact gate and, when required, review records for the exact attempt and revision. Exceptions:
`record-landing` marks operator-approved work done without that evidence, and tickets accepted
before evidence records existed stay done. With `scheduledGate` on, a revision lands before the full
check, but acceptance and dependents still wait for it.

## ADR-006 - Separate evidence extraction from bug-rating rules

2026-11-13 - Accepted. Scratch prototype only; production integration pending.
The orchestrator interprets evidence; code applies explicit rating and filing rules. The first Luna
judge disagreed with three fixture expectations; categorical extraction plus `rate.py` matched all
five. Rejected: unconstrained prose ratings. The cost is a maintained rubric, and evidence can still
be misinterpreted. Fix scope, blast radius, and blocked status remain separate.

## ADR-007 - Reuse bookkeeping and checks without assuming they dispatch

2026-11-13 - Accepted direction. Native integration pending.
Reuse poteto's orchestration store and model-agnostic action-checks hooks rather than fork their
implementations. The store provides bookkeeping, not worker creation. Probes passed unchanged;
durable dispatch reconciliation still belongs to the factory. The cost is an explicit integration
boundary whose supported APIs and lifecycle must be tested.
See [trial evidence](workflow-trials.md).

## ADR-008 - Setup configures a repository; starting work is separate

2026-11-13 - Proposed. Installer and native runtime pending.
Use a repeatable `setup-factory` entry point with a check-only mode. Keep configuration versioned,
runtime state separate, and execution disabled after setup. Rejected: an installer that also starts
workers or enables schedules. The cost is a separate start action, which keeps installation from
silently authorizing work. Distribution and installation paths remain open until native dispatch
is proven in a second repository.

## ADR-009 - Builders isolate changes; one integrator lands them

2026-11-13 - Accepted boundary. Native implementation in progress.
Give each builder a branch and worktree; serialize integration and return corrections to its owner.
Rejected: workers committing directly into the integration checkout. Isolation costs worktree
lifecycle bookkeeping but keeps unfinished work out of accepted state. The pipeline separates
landing checks from a scheduled full gate and risky-change review, following
[Kit Langton's example](https://x.com/kitlangton/status/2119860603229724930). Those later stages
remain unimplemented in the native slice; no fast lane is authorized by the diagram alone.

## ADR-010 - Run in the coordinator orb with SQLite

2026-11-13 - Accepted direction. Database, dashboard, and restore implementation pending.
Install into the existing repository's Amp orb, not a separate cloud deployment per project.
Keep coordinator state and project memory in SQLite and return JSON through the coordinator API.
Expose one dashboard origin through an Amp portal; Vite may proxy API requests during development.
Rejected: requiring a local laptop service or browser access to worker files. SQLite replaces the
prototype's file persistence, not a second source of truth. Orb deletion requires an external,
consistent checkpoint and tested restore; the storage destination remains undecided. A supervised
service or portal does not make a paused orb always-on.

2026-11-13 - Clarification. Package the factory as a repo-contained app service, like Storybook.
Version its tool files and service configuration alongside the application. Keep SQLite runtime
data inside the checkout, separate from versioned configuration. This does not require a globally
installed tool or a separate deployment. Backup policy for the live database remains open.

## ADR-011 - Save phase lessons, retrieve only relevant evidence

2026-11-13 - Accepted direction. Summary persistence and retrieval pending.
Record findings, encountered bugs, failed approaches, self-corrections, and open questions after
substantial phases. Key records by project, phase, and source revision with thread and evidence
links.
Retrieve scoped lessons for later work rather than replay transcripts. Rejected: treating generated
summaries as verified truth or acceptance evidence. This costs evidence review and supersession
tracking but preserves useful corrections without growing every worker's prompt indefinitely.

## ADR-012 - Back up project state to a separate private repository

2026-11-13 - Accepted direction. Snapshot and restore implementation pending.
Resolve ADR-010's backup destination: keep the live SQLite database git-ignored in the application
repo and push consistent snapshots to a separate private GitHub repo, keyed by stable project
identity. One private repo may serve several projects. Only the orchestrator has backup access.
Restore and validate the latest confirmed snapshot before replacement-orb dispatch; failed access
must not reset history. Reject conflicting updates without force-pushing or merging SQLite files.
Enforce one active orchestrator per project; rejected Git pushes alone do not enforce ownership.
Backup permission is separate from application publishing permission. Rejected: private memory in
public application history or a hosted database per project. Git suits small phase-level snapshots,
but binary history grows and work since the last confirmed push remains unprotected. Retention and
size limits remain open. No private repo creation or push is authorized by this decision alone.

2026-11-13 - Command boundary. `factory backup`, the dashboard's **Back up now** button, and
authorized phase checkpoints call one deterministic backend operation. The button uses a protected
POST endpoint; credentials and destination configuration stay server-side. Serialize duplicate
requests and report success only after remote confirmation. No model call or application push is
part of this operation. Command, endpoint, and button implementation remain pending.

## ADR-013 - Preserve accepted work before retiring worker orbs

2026-11-13 - Accepted direction. Worker retirement implementation pending.
Keep the factory service and database in the orchestrator orb. Retire disposable workers only after
revision-bound verification, integration, preservation of code and required evidence outside the
worker orb, and confirmed private backup of the accepted outcome and lessons. Pending corrections
return to the same worker. Failed backup or missing delivery permission blocks retirement without
granting publishing rights. Record retirement separately and make cleanup idempotent. Rejected:
archiving on an idle turn or leaving evidence only in the deleted orb. Retaining a worker longer
costs resources but avoids losing recoverable work; archival is not itself proof of acceptance.

## ADR-014 - Use native Amp events and a single steering target

2026-11-13 - Accepted direction. Native observations exist in the prototype; chat is pending.
Subscribe to Amp thread state and title events, keeping the factory independent of model and
provider. Reconcile missed observations without model calls. Reject provider-specific hooks and
idle-as-acceptance rules. V1 dashboard chat appends only to one configured orchestrator thread
through a protected backend endpoint. Reject arbitrary browser-selected targets and client-side
Amp credentials. Durable request IDs and explicit uncertain-delivery states are required because
retries can otherwise send the same steering instruction twice.

## ADR-015 - Projects own declarative factory definitions

2026-11-13 - Accepted direction. Schema, migration, and runtime loading are not implemented.
Keep the engine shared and project-specific factory behavior in versioned repository files. Use
YAML for operational declarations, Markdown for agent instructions and notes, and JSON for schemas
and machine contracts. Each value has one authoritative home. Reuse existing service definitions
rather than copy them into a second configuration system. Exact paths remain an implementation
decision; `.factory.json` continues to work until an explicit migration is implemented.

The backend validates and resolves one effective definition for execution and frontend capability
display. Pin its revision or digest to worker runs. Reload changes future work, not active ownership
or acceptance gates. Hooks use supported native events and bounded, permission-checked actions;
they cannot replace engine safety rules. Setup and refresh do not execute declared actions.

Rejected: per-project engine forks, configuration duplicated across backend and frontend, and
encoding the entire engine or arbitrary UI layouts in YAML. Schema validation and migration add
maintenance, but keep supported customization explicit and upgrades reviewable. Public-safe
definitions stay separate from private runtime memory and secrets. See R15 and backlog F12.

## ADR-016 - Measure verified delivery, not activity

2026-11-13 - Accepted direction. Effectiveness reporting and cost ingestion are not implemented.
Use revision-bound delivery and check records for first-pass CI, recovery, workflow delay, and
post-landing repair reporting. Show denominators and evidence coverage. No CI is unknown, not green;
a successful rerun does not erase the initial failure. Support direct-commit delivery alongside
optional PR records. Keep scorecard dimensions and mandatory gates separate from advisory judgments.

Use the supported [Amp thread usage API](https://ampcode.com/api/external) for reported spending.
Thread totals are cumulative and exclude child-thread usage; aggregate explicit thread identities
once, without adding included component costs again. Keep BYOK list-price estimates, shared
overhead, partial periods, and unavailable data explicit. Collect authorized observations within
the source retention period rather than reconstruct past costs from current token prices.

Rejected: a single factory health score, PR/test counts as quality, missing checks as success,
and copying the reference dashboard's aesthetics. Source correlation and versioned metric
definitions add storage and maintenance but make changes in reported effectiveness explainable.
Scoring and reporting do not authorize extra model calls or policy changes. See R16 and F13.

## ADR-017 - Spend orb time and wakes only when work can move

2026-12-23 - Accepted. The operator asked for the orb fix, raised its cost and approved stopping the
watchdog and the single wake. An agent chose the time limits and the `last-run-failed` recovery.
Hold an Amp keep-alive lease only while a ticket can move without the operator. Release it after two
hours without a stage change during active work, 30 minutes otherwise, and while paused, finished,
parked or waiting on a provider limit. Clear the watchdog once only the operator can act. After a
provider limit, schedule one wake a minute past the reset (30 minutes assumed if none is given),
record it before sending and never retry. Rejected: an always-awake orb and polling. The orb can
sleep while waiting for a person, a lost wake is not repeated, and there is no daily spending cap.

2026-12-23 - Implemented
([`b2d851e`](https://github.com/mite404/software-factory-test/commit/b2d851e),
[`703e665`](https://github.com/mite404/software-factory-test/commit/703e665),
[`b007832`](https://github.com/mite404/software-factory-test/commit/b007832)). Retaking the lease
after a crash, the `last-run-failed` recovery and a wake of a sleeping orb are not proven live.

## ADR-018 - From attempt three, only critical findings reject

2026-12-24 - Accepted. The operator wants unattended progress that stops for work that does not
match its ticket, and asked for a reviewer trial before merge. An agent wrote the wording and chose
to make recorded outcomes final.
Any finding rejects attempts one and two. Later, only `critical` rejects. Critical means ordinary
use fails a requirement, does excluded work or breaks behavior, or a likely path loses data, opens a
security hole or spends without approval; its evidence names the requirement and the steps. Save the
settled outcome with its findings and never recompute it under a newer rule. Rejected: blocking
every later attempt on warnings. Known warnings can land, a mislabelled serious problem can too, and
a recorded pass can carry findings. Follow-up tickets depend on the Foreman prompt, not code.

2026-12-24 - Implemented
([`1b954b4`](https://github.com/mite404/software-factory-test/commit/1b954b4),
[`8853868`](https://github.com/mite404/software-factory-test/commit/8853868)). The final wording ran
once on each of six trial cases. No live ticket is confirmed to have passed this way.

## ADR-019 - A separate cold thread reviews the worker

2026-11-26 - Accepted.
A fresh thread that never sees the worker's conversation reviews the candidate, and the worker keeps
the ticket. This replaces ADR-001's "keep review together". Prefer a reviewer from another model
supplier. To save tokens the operator accepted an OpenAI reviewer for OpenAI workers, and still
wants the other supplier for more serious work. Do not read the current default as dropping that
preference.

2026-12-24 - Amended by the operator. For now the default worker is Claude Opus 5.6 at medium
effort and the Foreman stays on Sol at medium. OpenAI workers are reviewed by Claude Fable 5.2 and
Claude workers by GPT-6.3 Astra, both at high effort, which ends the token-saving exception above.
Moonshot AI workers are reviewed by GPT-6.3 Astra at medium. Generated installs also still accept a
Sol 6.2 medium worker so existing factories keep running; an agent chose that.

2026-12-24 - Implemented
([`2ad0ba4`](https://github.com/mite404/software-factory-test/commit/2ad0ba4),
[`31ca519`](https://github.com/mite404/software-factory-test/commit/31ca519)). No live worker or
reviewer run on these models is confirmed.
