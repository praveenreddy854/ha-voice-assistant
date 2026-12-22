# Telemetry review: December 22, 2026

Compared retained IDs with the December 21 snapshot: 41 new synthetic runs,
four production traces and three online assessments. All three synthetic
batches completed with no missing run summaries, execution/grading errors or
new alert IDs. Recorded-session discovery returned no warnings; the online
worker heartbeat was current when sampled.

| Suite | Runs | Task pass / fail | Handling pass | Reporting pass |
| --- | ---: | ---: | ---: | ---: |
| TV | 12 | 10 / 2 | 12 | 12 |
| Scheduling | 17 | 11 / 6 | 17 | 17 |
| Realtime reasoning | 12 | 11 / 1 | 12 | 12 |

Scheduling includes one confirmation attempt. The TV and scheduling task
failures are expected unavailable, invalid, ambiguous or rejected outcomes;
their passing handling/reporting grades do not mean the tasks completed.

The deployed realtime adapter now reports simulator-11. The remaining realtime
task failure is a reproducible fixture defect: a complete positive brightness
command followed by the exact restriction “Do not change any other devices”
is rejected unless it also includes “only” or “just.” The oracle strips that
restriction before checking the mandatory exclusivity token.

Issue #89 tracks the fix. The brightness grammar retains the exact trailing
restriction and requires either it or an explicit only/just qualifier. The
full anchored grammar still rejects missing scope, negation, wrong entities
or values, additional actions and exception clauses. Only this fixture moves
to version 6; the adapter moves to simulator-12.

Full production and online packets show a read-only charging-status request
that could not be mapped to the supplied inventory. No matching live-status
entity was supplied, no device request was sent and no charging state was
invented. The two realtime assessments pass their routing/check-in objectives;
the downstream assessment fails task fulfillment and passes handling/reporting.
These records do not justify a device-control code change. PRs #82 and #85
are merged. Raw household packets remain local.

Validation: the new isolated regression fails the original matcher. All 554
mocked backend tests, TypeScript noEmit, 10 AI review policy fixtures and diff
checks pass. Replaying the exact retained brightness handoff in the updated
fixture produces one accepted handoff and zero violations. No paid model rerun
or live-device action was performed; the replay does not establish physical
completion. After merge and deployment, verify simulator-12 and the next
scheduled fixture result.
