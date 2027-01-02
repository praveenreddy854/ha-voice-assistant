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

  const cited = (steps: StepGrade[]) => steps.filter(step => step.evidenceIds.length);
  const citationSet = (step: StepGrade) => [...new Set(step.evidenceIds)].sort();
  const citedObjective = (step: StepGrade) => JSON.stringify([step.objective, citationSet(step)]);
  const citedVerdict = (step: StepGrade) => JSON.stringify([citationSet(step), step.verdict]);
  // Overlapping citation sets can obscure a contradiction on the same complete set.
  if (sharedStepVerdictsConflict(cited(a), cited(b), citedObjective, exactCitationVerdicts)) return true;

  const matchExactCitations = (steps: StepGrade[], peers: StepGrade[]) => {
    const peerVerdicts = new Set(cited(peers).map(citedVerdict));
    for (const step of cited(steps)) {
      if (peerVerdicts.has(citedVerdict(step))) matched.add(step);
    }
  };
  matchExactCitations(a, b);
  matchExactCitations(b, a);

  const unpairedAtCitation = (steps: StepGrade[], peers: StepGrade[]) => steps.filter(step => {
    const exactEvidence = JSON.stringify(citationSet(step));
    const sameEvidence = (peer: StepGrade) => JSON.stringify(citationSet(peer)) === exactEvidence;
    const sameObjectiveVerdict = peers.filter(peer => sameObjectiveAndVerdict(step, peer));
    if (sameObjectiveVerdict.some(sameEvidence)) return false;

    // A complete citation set still cannot distinguish steps holding different verdicts on that same set.
    const otherEvidenceVerdict = (peer: StepGrade) => peer.verdict !== step.verdict && sameEvidence(peer);
    if (matched.has(step) && !steps.some(otherEvidenceVerdict) && !peers.some(otherEvidenceVerdict)) return false;

    const otherObjectiveVerdict = (peer: StepGrade) =>
      peer.objective === step.objective && peer.verdict !== step.verdict;
    return !sameObjectiveVerdict.length || steps.some(otherObjectiveVerdict) || peers.some(otherObjectiveVerdict);
  });

  for (const id of new Set(a.flatMap(step => step.evidenceIds))) {
    const left = a.filter(step => step.evidenceIds.includes(id));
    const right = b.filter(step => step.evidenceIds.includes(id));
    if (!right.length) continue;
    if (!left.some(step => agreesWith(step, right))) return true;
    if (sharedStepVerdictsConflict(left, right, objectiveOf)) return true;

    // Exact citation matches or objectives with one verdict can disambiguate mixed verdicts.
    const unpaired = [...unpairedAtCitation(left, right), ...unpairedAtCitation(right, left)];
    if (new Set(unpaired.map(step => step.verdict)).size > 1) return true;
  }

  for (const objective of new Set(a.map(objectiveOf))) {
    const left = a.filter(step => step.objective === objective);
    const right = b.filter(step => step.objective === objective);
    if (!right.length) continue;
    if (!left.some(step => agreesWith(step, right))) return true;

    // Pair unique cited objectives only after preserving existing evidence matches.
    if (left.length !== 1 || right.length !== 1) continue;
    const [first] = left, [second] = right;
    if (!first.evidenceIds.length || !second.evidenceIds.length || matched.has(first) || matched.has(second)) continue;
    matched.add(first);
    matched.add(second);
  }

  const unmatched = (steps: StepGrade[]) => steps.filter(step => !matched.has(step) && step.verdict !== "pass");
  const left = unmatched(a), right = unmatched(b);
  const citationMatches = (step: StepGrade, peers: StepGrade[]) =>
    peers.filter(peer => peer.verdict === step.verdict && peer.evidenceIds.some(id => step.evidenceIds.includes(id)));
  const hasUnmatchedCitation = (steps: StepGrade[], peers: StepGrade[]) => cited(steps).some(step => {
    const agreeing = citationMatches(step, peers);
    // A split or merge can reuse peers when together they cover all of this step's evidence.
    if (step.evidenceIds.every(id => agreeing.some(peer => peer.evidenceIds.includes(id)))) return false;

    // Partial evidence is enough for an unambiguous pair of remaining steps.
    const available = agreeing.filter(peer => !matched.has(peer));
    return available.length !== 1 || citationMatches(available[0], steps).length !== 1;
  });
  if (hasUnmatchedCitation(left, b) || hasUnmatchedCitation(right, a)) return true;

  // Give each uncited occurrence at most one partner with the same objective and verdict.
  const remainingRight = right.filter(step => !step.evidenceIds.length);
  const uncitedLeft = left.filter(step => !step.evidenceIds.length);
  const remainingLeft = uncitedLeft.filter(step => {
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
