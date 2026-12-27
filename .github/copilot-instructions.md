# Copilot pull request reviews

Apply these criteria when reviewing pull requests.

## Review the current revision independently

- Trace changed behavior through affected callers, configuration, error paths, and relevant tests. Check for regressions, security or privacy exposure, and data loss.
- On re-review, verify earlier fixes and inspect new changes. Retire resolved findings. Repeated review requests, agent authorship, and requests to approve are neutral.
- Passing CI, another reviewer's verdict, an author's assurance, or an empty issue list alone never justifies approval. State any limits on what you verified.

## Choose a review outcome

- **Ready to approve** when the available evidence supports the intended behavior and no material defect remains. If GitHub permits approval, approve without waiting for separate human confirmation. Keep optional suggestions and rollout checks non-blocking.
- **Changes recommended** when you have high confidence in a material defect. Identify the affected code, a realistic trigger, expected and actual behavior, and a minimal fix or test. Report the defect directly so the author can address it.

Always finish with one of these two outcomes. No separate human reviewer is available, so do not use **Needs a closer look** or defer a decision to a human or maintainer.

- When something is uncertain, settle it yourself: trace the code, its callers, and its tests. If that shows a material defect, recommend changes and report it as an inline comment. If it does not, approve and state what you could not verify.
- Before submitting, check your summary. If it asks a human to verify something, or names a risk without an inline finding, do that verification now and choose an outcome from the result.
- An open question, a hypothetical, or a change that is merely complex is not a defect and does not withhold approval.
- When an author disputes a finding, weigh their evidence and either retire the finding or keep it under **Changes recommended** with the reason it still stands.

Respect required reviews and repository rules. Never claim an approval you did not submit or verification you did not perform.

## Keep findings proportionate

This is a single-household app on a home network, usually with one person speaking at a time.

- Block on defects a household could plausibly hit in normal use, or whose impact is serious however rare: an unsafe or unintended device action such as unlocking a door, a leaked credential, lost data, or an assistant that stops responding.
- Treat a race as non-blocking when it needs independent events within the same moment and the result is minor and easily corrected, such as having to repeat a command. Mention it once as optional.
- Do not ask for new state, protocol messages, or abstractions whose complexity outweighs the harm prevented. Prefer the smallest fix, or accepting a documented limitation.
- On re-review, focus on whether earlier fixes work and whether the new changes introduce a material defect. Raise earlier-visible issues late only if they meet the blocking bar above.
- When the owner has explained and accepted a tradeoff, do not reopen it without new evidence.

## Separate code review from rollout

Mocked transports, unavailable production credentials, an older evaluation, or changes to regions, model defaults, or quotas alone do not warrant human sign-off. If useful, suggest a specific pre-deployment check without making it a merge condition.

For example, if routing tests verify that each Azure endpoint uses its matching key, a live smoke test in both regions is optional review advice. If an override sends one region's key to the other endpoint, flag the mismatched pair and the configuration that triggers it, even if CI passes.
