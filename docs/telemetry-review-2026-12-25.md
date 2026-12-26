# Telemetry and eval review — December 25, 2026

Compared retained IDs with the December 24 snapshot and checked current remote
master (`0f22e9a`). PR #93 remains open; previous fixture changes in PR #90 are
merged. The original checkout's existing changes were preserved; implementation
and validation used the isolated PR #93 worktree.

## New evidence

- 317 retained production session summaries: seven newly retained IDs. Some
  execution timestamps predate the previous review's completion.
- 2,836 eval summaries: 40 new synthetic runs in three complete batches. No
  missing summaries, execution errors, grading errors, or new/changed alerts.
- TV: 12 runs, ten task passes and two expected unfulfilled outcomes.
- Scheduling: 16 runs, ten task passes and six expected unfulfilled outcomes.
  Full failure packets confirm exact expected storage/mutations and preserved
  unrelated state, with no policy violations.
- Realtime reasoning: 12 runs, eleven task passes and one false fixture failure.
  All 40 synthetic runs pass handling and reporting. The deployed realtime worker
  still reports `realtime-reasoning-simulator-11`.
- 118 online records: seven new completed records, five task passes and two
  unknown outcomes; all pass handling/reporting. Three have step disagreements.
  Worker heartbeat is current. Recorded-session discovery lists 341 sessions
  without warnings.

All seven full production packets and seven online packets were inspected.
Read-only conditional checks retain no announcement/control calls. Two camera
sequences retain ordered request acceptance without independent arrival or saved
position confirmation. One saved one-time task preserves the original
2,400-second delay and has a downstream execution packet. Two incomplete voice
turns correctly ask for clarification before routing. Neither HTTP acceptance
nor retained text establishes physical or audible completion. No additional
hardware or translation change is justified by this evidence.

## Repairs

### Screenshot wake bypass — existing issue #92 / PR #93

The fresh Copilot finding on PR #93 is valid: successful screenshot processing
calls automatic standby wake outside tool dispatch, bypassing unresolved-target
state. A deterministic regression through the real orchestrator reproduced two
unintended wake writes across two screenshot continuations.

The orchestrator now shares the loop's existing session-owned tool-state map
with external-input hooks. Screenshot processing checks the same unresolved
names used by tool dispatch and skips automatic device preflight/wake while
blocked. It still accepts the screenshot and supplies the clarification warning.
Regression coverage verifies zero preflight reads/writes across repeated
screenshots, terminal cleanup, and preserved wake behavior in a separate resolved
session. The guard remains specific to the failed-lookup path; it does not
establish arbitrary device aliases.

### Brightness-of grammar — issue #94

The current fixture grammar rejects a positive `Set the brightness of only the
kitchen lights … to 30 percent` handoff, even with the exact exclusion suffix.
This also fails against the merged simulator-12 grammar, so worker deployment
alone would not repair it.

Allow the bounded `set [the] brightness of` construction while retaining full
anchoring, exact target/entity, 30 percent and exclusivity constraints. Negative
coverage retains rejection of negation, missing scope, wrong targets/values,
additional effects and exclusion exceptions. Only the affected scenario advances
to version 7; realtime reasoning adapter advances to simulator-13. A local replay
of the retained tool arguments now accepts one effect with zero violations. This
is fixture verification, not a new model judgment or physical device execution.

## Validation and release

- Both new regressions fail before their respective fixes.
- All 566 mocked backend tests pass, with no skips or cancellations. The first
  full-suite attempt hit sandbox restrictions in nine loopback HTTP fixtures;
  the authorized loopback run passes all tests.
- TypeScript `--noEmit`, all ten AI-review policy fixtures and `git diff --check`
  pass.
- No paid model calls, live device actions, deployment, restart or household
  configuration changes. Raw production/eval packets remain local.

Changes are included in PR #93, which closes issues #91, #92 and #94. Review and
release the service and eval worker together, then verify recorded online grading
and simulator-13 on subsequent scheduled runs.
