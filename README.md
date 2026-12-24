# Software factory

A prototype that works through an application's tickets with Amp threads. A Foreman thread
dispatches each ticket to a worker thread in its own Git worktree, runs the project's checks and an
optional cold review, and fast-forwards only the revision it checked. Factory state lives in SQLite
inside the repository's Git directory.

Cross-orb workers, worker retirement and dashboard chat are not built. `src/` is a small slug
library used as a trial target, and `factory/dev` is an earlier bash engine that the rules below do
not describe.

## Run it

Install into another Git repository. You need Bun, the `amp` CLI and the `poteto-mode` skill (or
`--store /path/to/orch/store.ts`).

```sh
bun factory/setup-factory.ts --repo /path/to/repo \
  --prd docs/prd.md --verify 'bun test' --scope src/
bun factory/setup-factory.ts --repo /path/to/repo --check
```

Setup leaves execution off. Add `--review` to the first command to turn on cold review. Then:

1. Add tickets to `.factory-tickets.json`, such as
   `[{ "id": "T1", "brief": "Add a slug length test", "after": [] }]`.
2. Set `permissions.execute` to `true` in `.factory.json`.
3. Commit the setup changes. The factory will not dispatch from a dirty checkout.
4. Open `amp --mode factory-foreman` in that repository and ask the Foreman to `start`.

To see the dashboard on recorded data, without a factory, run `amp orb services ensure` in an Amp
orb. [factory/README.md](factory/README.md) covers configuration, recovery, upgrades and the live
dashboard.

## Verify it

```sh
bun install --frozen-lockfile
bash factory/checks.sh guard
bun run format:check
bun run lint:ci
bun run typecheck
bun run test
bun run fallow:ci
```

CI runs the same commands. They use fixtures for remote Amp threads, so passing them does not prove
a live dispatch.

## Rules that govern changes

[docs/adr.md](docs/adr.md) records each decision. "Accepted" there means chosen; only its dated
implementation notes say what shipped.

| Rule                                                                                                                   | Works today                                                                                                 | Limits                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One execution thread owns a ticket ([ADR-001](docs/adr.md#adr-001---one-execution-thread-owns-one-ticket))             | Corrections return to the same worker thread and worktree.                                                  | Review runs in a separate thread ([ADR-019](docs/adr.md#adr-019---a-separate-cold-thread-reviews-the-worker)). Executor reconnection and cross-orb work are unproven. |
| Events advance work; schedules recover it ([ADR-003](docs/adr.md#adr-003---events-advance-work-schedules-recover-it))  | Thread state changes and the Foreman's turns trigger reconciliation; a watchdog schedule backs them up.     | Some steps wait for a Foreman turn. Waking a sleeping orb is unproven live.                                                                                           |
| Acceptance belongs to a verified revision ([ADR-005](docs/adr.md#adr-005---acceptance-belongs-to-a-verified-revision)) | Passing checks, and review when required, bind to one attempt and commit. An idle thread is not acceptance. | With `scheduledGate` on, code lands before the full check runs. `record-landing` records operator-approved work merged outside the gate.                              |
