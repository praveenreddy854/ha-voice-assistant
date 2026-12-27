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

/**
 * Objectives are free text, so steps are compared through the evidence they cite, or an identical objective.
 * Anything that cannot be shown to agree is a conflict: a step that did not pass needs a counterpart with the
 * same verdict. Only passing steps may be split, merged or omitted freely.
 */
function stepsConflict(a: StepGrade[], b: StepGrade[]): boolean {
  const matched = new Set<StepGrade>();
  const same = (left: StepGrade, right: StepGrade) => left.objective === right.objective && left.verdict === right.verdict;
  const verdicts = (steps: StepGrade[]) => [...new Set(steps.map(step => step.verdict))].sort().join();
  const citations = (step: StepGrade) => {
    // An objective with one verdict throughout is one agreed step, so an extra citation by one judge is not a conflict.
    const peers = [...a, ...b].filter(other => other.objective === step.objective);
    return (peers.every(other => other.verdict === step.verdict) ? peers : [step])
      // Steps without evidence (only unknown or not_applicable) are compared with each other.
      .flatMap(other => other.evidenceIds.length ? other.evidenceIds : [""]);
  };
  for (const keys of [(step: StepGrade) => [step.objective], citations]) {
    for (const key of new Set(a.flatMap(keys))) {
      const left = a.filter(step => keys(step).includes(key)), right = b.filter(step => keys(step).includes(key));
      if (!right.length) continue;
      if (verdicts(left) !== verdicts(right)) return true;
      // Mixed verdicts on one item may be swapped between steps; only identical objectives can rule that out.
      const unpaired = [...left.filter(step => !right.some(other => same(step, other))), ...right.filter(step => !left.some(other => same(step, other)))];
      if (new Set(unpaired.map(step => step.verdict)).size > 1) return true;
      for (const step of [...left, ...right]) matched.add(step);
    }
  }
  return [...a, ...b].some(step => step.verdict !== "pass" && !matched.has(step));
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
