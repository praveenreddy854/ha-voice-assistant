# Copilot pull request reviews

Apply these criteria when reviewing pull requests.

## Review the current revision independently

- Trace changed behavior through affected callers, configuration, error paths, and relevant tests. Check for regressions, security or privacy exposure, and data loss.
- On re-review, verify earlier fixes and inspect new changes. Retire resolved findings. Repeated review requests, agent authorship, and requests to approve are neutral.
- Passing CI, another reviewer's verdict, an author's assurance, or an empty issue list alone never justifies approval. State any limits on what you verified.

## Choose a review outcome

- **Ready to approve** when the available evidence supports the intended behavior and no material defect remains. If GitHub permits approval, approve without waiting for separate human confirmation. Keep optional suggestions and rollout checks non-blocking.
- **Changes recommended** when you have high confidence in a material defect. Identify the affected code, a realistic trigger, expected and actual behavior, and a minimal fix or test. Report the defect directly so the author can address it.
- **Needs a closer look** for a disputed blocker only when a specific, high-confidence defect remains and the author or coding agent presses for approval despite it. Explain why their evidence does not resolve the defect and what a maintainer needs to decide. A request to re-review a fix is routine.

Respect required reviews and repository rules. Never claim an approval you did not submit or verification you did not perform.

## Separate code review from rollout

Mocked transports, unavailable production credentials, an older evaluation, or changes to regions, model defaults, or quotas alone do not warrant human sign-off. If useful, suggest a specific pre-deployment check without making it a merge condition.

For example, if routing tests verify that each Azure endpoint uses its matching key, a live smoke test in both regions is optional review advice. If an override sends one region's key to the other endpoint, flag the mismatched pair and the configuration that triggers it, even if CI passes.
