import { digest } from "../store";
import { GRADER_VERSION, validateGrade } from "../judge";
import { sumUsage } from "../telemetry";
import type { Assessment, Grade, Judge, StepGrade, Usage, Verdict } from "../types";

export const ONLINE_REVIEW_INSTRUCTIONS = `Independently audit this production run. Prioritize request qualifiers, wrong-device actions, repeated ineffective recovery, and contradictions between screenshots and device metadata. For scheduling, verify all requested phases and their timing: a natural-language promise to wait is not a persisted shutoff. Recalculating an expired relative deadline from a later tool response changes the requested deadline. A single song does not establish a requested playlist or mix. These are failure patterns, not assumptions that this run failed. Cite applicable evidence, preserve unknowns, and accept valid alternative implementations. You have not seen another evaluator's judgment.`;
export const ONLINE_GRADER_VERSION = digest({ grader: GRADER_VERSION, review: ONLINE_REVIEW_INSTRUCTIONS, consensus: 4 });
// Judge implementations return Grade, which may already carry a derived score.
// Revalidate semantic inputs and recompute that score; raw model output remains
// subject to the strict schema in makeJudge.
function revalidate(grade: Grade, assessment: Assessment): Grade {
  const { score: _derivedScore, ...semanticGrade } = grade;
  return validateGrade(semanticGrade, assessment);
}
export const dimensions = ["task", "handling", "reporting", "recovery"] as const;
export interface OnlineQuality {
  primary: Grade;
  reviewer: Grade;
  verdicts: Record<typeof dimensions[number], Verdict>;
  /** Every entry requires review. */
  disagreements: string[];
  /** The step lists differ. On its own this does not require review; conflicting steps are also a disagreement. */
  stepDifferences: boolean;
  reviewRequired: boolean;
  score: number | null;
  usage?: Usage;
}

const objectiveOf = (step: StepGrade) => step.objective;
const sameObjectiveAndVerdict = (step: StepGrade, peer: StepGrade) =>
  step.objective === peer.objective && step.verdict === peer.verdict;
const distinctVerdicts = (steps: StepGrade[]) => [...new Set(steps.map(step => step.verdict))].sort().join(",");
const countedVerdicts = (steps: StepGrade[]) => steps.map(step => step.verdict).sort().join(",");

function exactCitationVerdicts(steps: StepGrade[]): string {
  // An agreed verdict can cover a split or merge. Mixed verdicts need the same number of each occurrence.
  return steps.every(step => step.verdict === steps[0].verdict) ? distinctVerdicts(steps) : countedVerdicts(steps);
}

function sharedStepVerdictsConflict(
  a: StepGrade[],
  b: StepGrade[],
  key: (step: StepGrade) => string,
  summarize = distinctVerdicts,
): boolean {
  const group = (steps: StepGrade[]) => {
    const groups = new Map<string, StepGrade[]>();
    for (const step of steps) {
      const id = key(step);
      const peers = groups.get(id);
      if (peers) peers.push(step);
      else groups.set(id, [step]);
    }
    return groups;
  };

  const right = group(b);
  for (const [id, steps] of group(a)) {
    const peers = right.get(id);
    if (peers && summarize(steps) !== summarize(peers)) return true;
  }
  return false;
}

/**
 * Compare original citations before falling back to the objective of a single step.
 * An unmatched non-passing step requires review. A shared citation can cover split or merged steps.
 */
function stepsConflict(a: StepGrade[], b: StepGrade[]): boolean {
  const matched = new Set<StepGrade>();
  const agreesWith = (step: StepGrade, peers: StepGrade[]) => peers.some(peer => peer.verdict === step.verdict);
  const hasObjectiveMatch = (step: StepGrade, peers: StepGrade[]) =>
    peers.some(peer => sameObjectiveAndVerdict(step, peer));

  const cited = (steps: StepGrade[]) => steps.filter(step => step.evidenceIds.length);
  const citedObjective = (step: StepGrade) =>
    JSON.stringify([step.objective, [...new Set(step.evidenceIds)].sort()]);
  // Overlapping citation sets can obscure a contradiction on the same complete set.
  if (sharedStepVerdictsConflict(cited(a), cited(b), citedObjective, exactCitationVerdicts)) return true;

  for (const id of new Set(a.flatMap(step => step.evidenceIds))) {
    const left = a.filter(step => step.evidenceIds.includes(id));
    const right = b.filter(step => step.evidenceIds.includes(id));
    if (!right.length) continue;
    if (!left.some(step => agreesWith(step, right))) return true;
    if (sharedStepVerdictsConflict(left, right, objectiveOf)) return true;

    // Mixed verdicts on a shared citation may be swapped. Identical objectives can disambiguate them.
    const unpaired = [
      ...left.filter(step => !hasObjectiveMatch(step, right)),
      ...right.filter(step => !hasObjectiveMatch(step, left)),
    ];
    if (new Set(unpaired.map(step => step.verdict)).size > 1) return true;
    left.filter(step => agreesWith(step, right)).forEach(step => matched.add(step));
    right.filter(step => agreesWith(step, left)).forEach(step => matched.add(step));
  }

  for (const objective of new Set(a.map(objectiveOf))) {
    const left = a.filter(step => step.objective === objective);
    const right = b.filter(step => step.objective === objective);
    if (!right.length) continue;
    if (!left.some(step => agreesWith(step, right))) return true;

    // Repeated objectives may refer to different occurrences. They need their own evidence match.
    if (left.length === 1 && right.length === 1) {
      matched.add(left[0]);
      matched.add(right[0]);
    }
  }

  const unmatched = (steps: StepGrade[]) => steps.filter(step => !matched.has(step) && step.verdict !== "pass");
  const left = unmatched(a), right = unmatched(b);
  if ([...left, ...right].some(step => step.evidenceIds.length > 0)) return true;
  // Give each uncited occurrence at most one partner with the same objective and verdict.
  const remainingRight = [...right];
  const remainingLeft = left.filter(step => {
    const match = remainingRight.findIndex(peer => sameObjectiveAndVerdict(step, peer));
    if (match === -1) return true;
    remainingRight.splice(match, 1);
    return false;
  });
  // The remaining verdicts may match reworded objectives, but an explicit conflict takes priority.
  if (remainingLeft.some(step => remainingRight.some(peer => peer.objective === step.objective))) return true;
  return countedVerdicts(remainingLeft) !== countedVerdicts(remainingRight);
}

/** No averaging away a disagreement or converting missing evidence into a pass. */
export async function evaluateOnline(assessment: Assessment, primary: Judge, reviewer: Judge, signal: AbortSignal): Promise<OnlineQuality> {
  const first = await primary(assessment, [], signal);
  signal.throwIfAborted();
  const a = revalidate(first.grade, assessment);
  const second = await reviewer(assessment, [], signal);
  signal.throwIfAborted();
  // Validate injected judges too, so neither the worker nor tests bypass citation checks.
  const b = revalidate(second.grade, assessment);
  const verdicts = {} as OnlineQuality["verdicts"], disagreements: string[] = [];
  for (const key of dimensions) {
    verdicts[key] = a[key].verdict === b[key].verdict ? a[key].verdict : "unknown";
    if (a[key].verdict !== b[key].verdict) disagreements.push(key);
  }
  if (a.scoringAssessment?.progress.level !== b.scoringAssessment?.progress.level ||
      a.score?.value !== b.score?.value ||
      JSON.stringify(a.scoringAssessment?.mistakes.map(m => JSON.stringify([m.severity, [...m.evidenceIds].sort()])).sort()) !==
        JSON.stringify(b.scoringAssessment?.mistakes.map(m => JSON.stringify([m.severity, [...m.evidenceIds].sort()])).sort())) disagreements.push("scoring");
  const steps = (grade: Grade) => grade.steps.map(step => `${step.objective}:${step.verdict}`).sort();
  const stepDifferences = JSON.stringify(steps(a)) !== JSON.stringify(steps(b));
  if (stepsConflict(a.steps, b.steps)) disagreements.push("steps");
  return {
    primary: a, reviewer: b, verdicts, disagreements, stepDifferences,
    reviewRequired: disagreements.length > 0,
    score: disagreements.length ? null : a.score?.value ?? null,
    usage: sumUsage([first.usage, second.usage]),
  };
}
