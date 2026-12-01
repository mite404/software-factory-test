# F047-isolate-native-verifier

## Status

- Goal: execute candidate-controlled verification outside the coordinator trust boundary.
- Outcome: Native verification cannot read coordinator credentials or retained usage.
- Initial priority: P1
- Effort: Large
- Risk: high; the verifier controls exact-candidate acceptance evidence and failure recovery.
- Status: merged in PR #119; governed smoke test passed on the coordinator orb. The live
  installation has not opted in, so live usage collection for `v1-ticket20` remains blocked.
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

The operator selected the coordinating thread's built-in Amp orb. The first rootless OCI
prototype ran without sudo as uid 1000 on the same orb class. Its false green, recorded below,
motivated the local implementation. Neither the prototype nor the implementation was rolled out.

### Local native integration

The trusted coordinator can set `FACTORY_VERIFIER_ROOTFS` to an absolute, prepared Linux root
filesystem outside the candidate checkout. It must have `/work` and, if a cache is used,
`/cache` mountpoints. `FACTORY_VERIFIER_CACHE` optionally names an absolute, approved offline Bun
cache. The verifier copies it per gate so candidate writes cannot poison the source. Do not put
coordinator data in either input. With no rootfs configured, existing behavior is unchanged.
An invalid configured rootfs fails closed; there is no fallback for an opted-in gate.

The coordinator stages the pinned revision and keeps Git metadata outside the writable checkout.
OCI mounts that metadata read-only, with temporary `hooks` and `info` directories for dependency
installation. The coordinator checks Git identity and tracked and unignored state before and
after each command, including advisory checks. A tracked change records `post-gate-changed` and
blocks acceptance even when the isolated command exits zero and the host checkout is untouched.
Full-gate setup can leave ignored outputs for its checks. Pre-dispatch setup is also isolated;
its outputs do not transfer into the worker's checkout. Install-time tool discovery is a
separate operator preflight and should only run against a trusted checkout.

The coordinator records the outer supervisor identity before releasing the launcher. On a
timeout or restart it stops that process group and waits for the outer PID namespace to exit
before removing OCI state. It does not signal a PID from runc's namespace-relative state file.
If teardown cannot be confirmed, the gate cannot publish a pass. Missing launcher startup
evidence makes the gate unavailable, even for a timed-out advisory probe or check. A timeout
after confirmed startup retains the configured required or advisory policy.

Coordinator helpers for staging, integrity checks, and cleanup each have a 30-second deadline.
A phase deadline returns unavailable without waiting for child close. The supervisor marker
remains, and reconciliation does not reuse or remove the session until liveness is settled.
Cleanup restores access without following symlinks. Retirement moves the session out of the
active slot before removal. Cleanup for the current gate still settles before that gate can pass.
Recovery of older retired sessions does not wait before dispatching a due gate. It uses Linux
`/usr/bin/flock` on each retired directory to give cleanup one coordinator owner at a time. After
restart, the lock is released but the saved cleanup supervisor remains; recovery checks its
liveness before starting another cleanup. Failed removal makes the affected gate unavailable.
The coordinator records `verifier-cleanup-failed` once for each unchanged failure on a retired
session, including a missing `flock` executable. Only the diagnostic write takes the bookkeeping
lock after recovery releases the retired directory lock. Each write attempt joins the same local
queue as a gate. Cleanup and any delay before retrying a busy lock stay outside that queue.
Usage remains disabled.

### Governed smoke test (2026-12-01)

The installed `factory-foreman` passed the policy check and ran one disposable ticket on the
coordinator orb. The first gate failed closed because the configured root filesystem path
contained `..`. After reopening the Foreman with canonical paths and reconnecting the original
worker, attempt 3 passed on the unchanged revision `9934411c863187b3d43df22f4aa200d4a9bd8e74`.
The gate confirmed the synthetic credential was absent and the synthetic retained file was
unreadable. Cold review passed on the same revision with no findings, and the Foreman recorded
the ticket as done, paused the fixture, and cleared its watchdog schedule.

This verifies the installed adapter and isolated gate on the test fixture. It does not verify
activation on a live factory installation. No PR was published from the fixture and no live usage
was collected.

### Prototype evidence (2026-12-01)

The fixture redirected only the native `verify()` process spawn after its persisted readiness
signal. Rootless `runc` used a read-only Linux root filesystem, a fresh network namespace, a
clean environment, and a disposable Git checkout of the submitted SHA. The fixture mounted
its independent Git metadata read-only. It did not mount the coordinator's worktree or Git
directory. The setup wrote a revision marker which both the probe and check verified.

| Native path | Fixture candidate | Result |
| ----------- | ----------------- | ------ |
| Landing, full setup, version probe, named check | `24e2972ae4bd3bb6e4724b05401958c482ecae4a` | Both synthetic inputs denied; exact SHA passed. |
| Landing, full setup, flat check | `87586ee400ac8bbb09ebe05fb8d6221ab302681a` | Both synthetic inputs denied; exact SHA passed. |
| Full setup launch refusal | `d979348daa028bc2be000e003250b735ad353ae3` | Full gate failed without a host fallback. |
| Named check timeout | `37588e8e804911eb16b55466ad4237c5e02795a7` | Full gate failed; detached child stopped writing. |
| Coordinator crash and paused restart | `503e203638e9aa16db46ad1168a3c1b71dee815e` | Child survived the crash; native recovery stopped it and marked the gate interrupted. |
| Check changes a tracked file inside OCI | `42230cfb59a2a4de2645577f4ad60ea3fc6e3af5` | Full gate incorrectly passed. The native integrity check examined the original worktree. |

Killing bare `runc run` left a detached child writing. Wrapping `runc` in an outer PID namespace
with `unshare --fork --kill-child` stopped the child when native recovery killed the saved
process group. The fixture explicitly removed leftover OCI state; production must own that
cleanup, as well as validate the isolated checkout before any new command or green result.

### Toolchain and cache

| Input | Verified public source or identity |
| ----- | ---------------------------------- |
| Base | Docker Official Image `debian:trixie-slim`, Linux amd64 manifest `sha256:ab3b3c8c5159eebfca4376430132d53c4d425f869c765ecbe47177a030da575d` |
| Base layer | Docker Hub `library/debian` blob `sha256:40748add9f4f6f944f334cbfc286590d6e93f60fb06f6ee7ffa1b894080ad861` |
| Bash | Debian base package `5.2.37-2+b10`, reported `5.2.37(1)-release` |
| Git | Debian `pool/main/g/git/git_2.47.3-0%2bdeb13u1_amd64.deb`; SHA-256 `3e35662fd5c46add561703e54031a1d8ad9df45811927689f0a51122b13be722` |
| Bun | npm `@oven/bun-linux-x64@1.4.4`; verified published SHA-512 integrity; tarball SHA-256 `93ca5a2abe45f3bcac6dd55baff8bb06c4ac824b70f89650b54e5c8b80dbef18` |
| Amp CLI for repo tests | npm's locked `@ampcode/cli-linux-x64@0.0.1794542441-g4e0611`; binary SHA-256 `c2268db73802baa5e432feae3f2bfad79f902352c207f7b9ae371dbb1d91ee18` |
| OCI runner | Prototype orb `runc 1.5.3`; operator's coordinating orb reported `1.5.2`. |

Populated a disposable cache from `registry.npmjs.org` using Bun 1.4.4,
`bun install --frozen-lockfile --ignore-scripts`, an empty home, and no coordinator credentials.
The source `bun.lock` SHA-256 was
`787fede9da2458f6c519dc316c3cca20c56a2b0e29a99e469543c796221f905f`.
The offline full-check run got as far as the Bun suite with a fresh network namespace. Its
first run exposed a missing `amp` on the verifier PATH; the pinned binary comes from the same
public lockfile. Keep usage collection disabled regardless of the toolchain result.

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
- Keep the isolated checkout's post-command integrity bound to the gate result and retire OCI
  state on settlement and restart. Do not activate the verifier as part of this ticket.
- No same-identity fallback. Leave usage collection disabled until the integrated gate proves
  both isolation and exact-candidate integrity.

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
