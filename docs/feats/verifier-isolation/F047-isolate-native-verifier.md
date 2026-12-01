# F047-isolate-native-verifier

## Status

- Goal: execute candidate-controlled verification outside the coordinator trust boundary.
- Outcome: Native verification cannot read coordinator credentials or retained usage.
- Initial priority: P1
- Effort: Large
- Risk: high; the verifier controls exact-candidate acceptance evidence and failure recovery.
- Depends on: an operator-approved verifier launcher and dependency policy. Blocks v1-ticket20.
- Planned at: `30a3d5f267894108beaf62960cd1143850a84ef1`, 2026-12-01.
- Local path: `docs/feats/verifier-isolation/F047-isolate-native-verifier.md`

## Why this matters

Candidate code can run before the coordinator accepts its evidence. Enabling usage retention
would put another private file within reach of the current verifier.

## Current state

`factory/native.ts` runs setup, capability probes, and flat or named checks through `verify()`.
The command inherits the coordinator's OS identity and environment; `workerRunner` only selects
the executor for worker and reviewer threads. In a disposable repo, the scheduled native full
gate passed on the exact fixture commit after candidate code read both an inherited synthetic
credential and a mode-0600 synthetic usage file during setup, the probe, and the check.

Mount, PID, and network namespaces work inside an unprivileged user namespace in this orb.
Installed rootless `runc` ran BusyBox from a disposable root filesystem and denied access to both
synthetic inputs in a standalone probe. It did not run the native gate or its Bun dependencies.
There is no local Docker socket. Systemd needed the orb's existing passwordless sudo to start a
transient unit under a separate identity. Neither host capabilities nor launch permissions for
the production coordinator are confirmed. Do not require passwordless sudo by default.

## Approach

Use a coordinator-approved launcher that can run the exact candidate with its own writable
checkout and temporary files, without inheriting the coordinator environment, repository
metadata, credentials, retained data, or control sockets. Give the verifier only the runtime
and dependency access it needs. The coordinator owns gate identity, logs, evidence, and recovery.

## Scope

- In: preparation, capability discovery, landing and full gates, including flat and named checks
  and the retry path. Preserve their pinned commands, deadlines, and failure semantics.
- Out: usage collection and retention, real credentials, production enablement, provisioning,
  deployment, shared infrastructure, and worker or reviewer placement changes.
- Prerequisite: confirm the target host and a noninteractive launcher the coordinator is
  authorized to use. For rootless `runc`, confirm the target supports user and mount namespaces
  and supply an approved OCI root filesystem with the gate's pinned Bash, Git, Bun, and tools,
  plus an approved dependency source (for example an offline cache). Confirm how timeout and
  crash recovery will stop the whole verifier before it can write more output. No same-identity
  fallback. Leave usage collection disabled until the integrated gate proves isolation.

## Steps

1. **Confirm the launcher contract**. Exercise identity, filesystem, environment, dependency
   access, descendant teardown, and restart behavior with synthetic data on the target runtime.
2. **Route native verification commands**. Isolate setup, probes and checks without changing which
   candidate, pinned definition, or run attempt owns the resulting evidence.
3. **Prove native gate isolation**. Run candidate-controlled canaries on every phase and exercise
   success, required and advisory failure, timeout, startup refusal, and stale evidence.

## Test plan

- Through `createFactory().tick()`, show the unisolated control can read both synthetic inputs.
  Show the isolated candidate cannot read either, while ordinary checkout operations succeed.
- Require a positive marker and exact revision from setup, the capability probe, and the check so
  a missing command cannot look like isolation. Cover flat and named checks and the landing gate.
- Assert launcher failure never starts a host command or yields a green result. Exercise restart
  and timeout with a child process; do not accept evidence from a changed checkout or wrong SHA.
- On the clean candidate run `bash factory/checks.sh full`; record exact-candidate evidence.

## Why this approach?

Clearing environment variables still leaves the shared filesystem exposed. A linked Git
worktree points back to the coordinator's Git directory. A separate checkout and OS boundary
protect both the coordinator's private files and the gate evidence it writes.

## Files You'll Touch

| Path | Role | Contains | Edit or Read |
| ---- | ---- | -------- | ------------ |
| `factory/native.ts` | Gate execution | Command spawn, evidence, retries and recovery | Edit |
| `factory/native.test.ts` | Native integration | Actual gate path and exact-commit outcomes | Edit |
| `factory/config.test.ts` | Capability integration | Named checks and probe evidence | Read or edit |
| `factory/persistence.ts` | Durable contract | Candidate, gate and process identity | Read |
| `factory/README.md` | Operator contract | Verifier prerequisites and failure behavior | Edit |
| `docs/feats/v1/v1-ticket20.md` | Dependent ticket | Usage retention work | Read |

Prove the launcher with disposable inputs first; integrate with the common command execution path
before updating the operator contract. Revalidate preparation and recovery against the launcher.

## Initial state / preflight

The baseline fixture exercised the current scheduled full gate, not isolation. Before dispatch:

| Command or check | Expected result / action |
| ---------------- | ------------------------ |
| `git rev-parse HEAD` | Record dispatch SHA. |
| `git status --short` | Account for any changes before dispatch. |
| `git diff --stat 30a3d5f..HEAD -- factory/ .agents/` | Explain committed verifier drift. |
| `git diff -- factory/ .agents/` | Account for unstaged verifier changes. |
| `git diff --cached -- factory/ .agents/` | Account for staged verifier changes. |
| Confirm launcher and dependency policy | Stop if the operator has not approved both. |
| `bash factory/checks.sh full` | Capture the actual gate result for the dispatch SHA. |

## Done when

- [ ] The real native gate proves candidate-controlled setup, probes, and checks cannot read
  either synthetic input and can still run the expected commands for the exact candidate.
- [ ] Revision, pinned definition, logs, required/advisory checks, failure and recovery retain
  their existing semantics; an unavailable isolation boundary fails closed.
- [ ] The exact clean candidate passes the full gate. No live usage collection or deployment ran.
