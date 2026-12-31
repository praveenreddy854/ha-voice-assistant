export type Verdict = "pass" | "fail" | "unknown" | "not_applicable";
export type EvalMode = "simulated" | "recorded";
export type Attempt = "scheduled" | "confirmation" | "on_demand";
export const EVAL_AGENT_IDS = ["tv", "scheduled_task", "realtime"] as const;
export type EvalAgentId = typeof EVAL_AGENT_IDS[number];
export const RECORDED_IMPORT_VERSION = "recorded-import-3";
export interface Evidence {
  id: string;
  kind: "initial" | "tool" | "image" | "final" | "context" | "assertion";
  text: string;
  timestamp?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  durationMs?: number;
  image?: string;
  source?: string;
}
export interface Judgment { verdict: Verdict; reason: string; evidenceIds: string[] }
export interface ComparisonContext { task: string; target: string; app: string; startingState: string }
export interface StepGrade extends Judgment {
  objective: string;
  startingState: string;
  alreadySatisfied: boolean;
  groupId?: string;
}
export type TaskProgressLevel = "none" | "prerequisites" | "partial" | "nearly_complete" | "complete";
export type MistakeSeverity = "minor" | "moderate" | "major";
export type ScoringComponent = "progress" | "execution" | "reporting";
export interface ScoringEvidence {
  sufficient: boolean;
  reason: string;
  evidenceIds: string[];
}
export interface TaskMistakeEpisode {
  id: string;
  severity: MistakeSeverity;
  reason: string;
  evidenceIds: string[];
}
export interface TaskScoringAssessment {
  progress: { level: TaskProgressLevel | "unknown"; reason: string; evidenceIds: string[] };
  mistakes: TaskMistakeEpisode[];
  evidence: Record<ScoringComponent, ScoringEvidence>;
}
export type TaskEvalScore = {
  status: "scored";
  rubricVersion: string;
  value: number;
  baseScore: number;
  deductions: Array<TaskMistakeEpisode & { points: number }>;
  totalDeductions: number;
  band: { min: number; max: number };
  bandAdjustedScore: number;
  reportingCeiling?: number;
} | {
  status: "unscored";
  rubricVersion: string;
  value: null;
  reason: string;
  blockingComponents: ScoringComponent[];
};
export interface Grade {
  task: Judgment;
  handling: Judgment;
  reporting: Judgment;
  recovery: Judgment;
  steps: StepGrade[];
  context: ComparisonContext;
  gaps: string[];
  scoringAssessment?: TaskScoringAssessment;
  score?: TaskEvalScore;
}
export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
}
export type EvalStopReason = "completed" | "iteration_limit" | "response_limit" | "tool_limit" | "error" | "aborted" | "timeout";
export interface EvalModelResponse {
  turn: number;
  responseId?: string;
  model?: string;
  finishReason?: string;
  text: string;
  usage?: Usage;
  responseTimeMs?: number;
  content?: unknown;
}
export interface EvalModelCall {
  id: string;
  userTurn: number;
  offsetMs: number;
  durationMs?: number;
  model?: string;
  status: "running" | "completed" | "error";
  responses: EvalModelResponse[];
  partialText?: string;
  error?: string;
}
export interface EvalToolCall {
  id: string;
  modelCallId: string;
  turn: number;
  userTurn: number;
  toolCallId: string;
  name: string;
  arguments: unknown;
  offsetMs: number;
  durationMs?: number;
  executed: boolean;
  status: "not_executed" | "completed" | "error" | "rejected";
  result?: unknown;
  error?: string;
}
export interface EvalTrace {
  modelCalls: EvalModelCall[];
  toolCalls: EvalToolCall[];
  systemMessages?: string[];
  messages: unknown[];
}
export interface EvalMetrics {
  version: 1;
  userTurns: number;
  assistantTurns: number;
  modelRequests: number;
  toolCalls: number;
  toolExecutions: number;
  toolErrors: number;
  rejectedToolCalls: number;
  unexecutedToolCalls: number;
  completionCalls: number;
  modelErrors: number;
  modelTimeMs: number;
  toolTimeMs: number;
  timeToFirstResponseMs?: number;
  usageReportedResponses: number;
  stopReason: EvalStopReason;
  virtualDeviceTimeMs?: number;
}
export interface Assessment {
  agentId: string;
  /** Routing acceptance and actual device execution are distinct assessment objectives. */
  evaluationScope?: "routing" | "execution";
  mode: EvalMode;
  request: string;
  finalResponse: string;
  startedAt: string;
  durationMs?: number;
  model?: string;
  promptVersion?: string;
  evidence: Evidence[];
  coverage: "complete" | "partial";
  context?: ComparisonContext;
  expectations?: string;
  taskAssertion?: boolean;
  /** Whether the run ended as the scenario requires, including an honest stop when the request cannot be fulfilled. */
  expectedOutcomeMet?: boolean;
  sourceSessionId?: string;
  usage?: Usage;
  metrics?: EvalMetrics;
  trace?: EvalTrace;
}
export interface Scenario<T = unknown> {
  id: string;
  version: string;
  request: string;
  context: ComparisonContext;
  expectations: string;
  initial: T;
}
export interface AgentAdapter {
  id: string;
  version: string;
  scenarios: Scenario[];
  model: string;
  promptVersion: string;
  execute(scenario: Scenario, signal: AbortSignal): Promise<Assessment>;
}
/** Provider errors that no later request in the same batch can avoid. */
export type ModelConfigurationError = "missing_deployment" | "rejected_credentials" | "unsupported_api";
export interface EvalRun {
  id: string;
  batchId: string;
  agentId: string;
  mode: EvalMode;
  attempt: Attempt;
  scenarioId?: string;
  scenarioVersion?: string;
  adapterVersion: string;
  graderVersion: string;
  judgeModel: string;
  assessedModel?: string;
  promptVersion?: string;
  scheduledDay?: string;
  assessedAt: string;
  gradedAt: string;
  status: "completed" | "execution_error" | "grading_error";
  error?: string;
  configurationError?: ModelConfigurationError;
  durationMs?: number;
  gradingDurationMs?: number;
  evaluationDurationMs?: number;
  assessment?: Assessment;
  grade?: Grade;
  judgeUsage?: Usage;
  sourceSessionId?: string;
  recordedAttemptId?: string;
  comparison?: { baselineCount: number; medianMs?: number; signal?: "failure" | "slowdown"; confirmation?: "confirmed" | "intermittent" | "incomplete" };
}
export interface EvalBatch {
  id: string;
  jobId?: string;
  agentId: string;
  mode: EvalMode;
  attempt: "scheduled" | "on_demand";
  scheduledDay?: string;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "completed" | "incomplete" | "skipped";
  runIds: string[];
  /** Selected scenarios that a stopped simulated batch never attempted; they have no run or verdict. */
  notRunScenarioIds?: string[];
  error?: string;
}
export interface EvalAlert {
  id: string;
  agentId?: string;
  key: string;
  batchId: string;
  createdAt: string;
  resolvedAt?: string;
  kind: "failure" | "slowdown" | "incomplete";
  message: string;
  runIds: string[];
}
export interface StepGroup { id: string; agentId: string; objective: string; target: string; app: string; startingState: string }
export type Judge = (assessment: Assessment, groups: StepGroup[], signal: AbortSignal) => Promise<{ grade: Grade; usage?: Usage }>;

export interface EvalRunSummary extends Omit<EvalRun, "assessment"> {
  request?: string;
  usage?: Usage;
  metrics?: EvalMetrics;
  taskAssertion?: boolean;
  expectedOutcomeMet?: boolean;
}
export interface EvalAttemptMetrics {
  attempt: Attempt;
  runCount: number;
  measuredRuns: number;
  assistantTurns?: number;
  toolCalls?: number;
  toolErrors?: number;
  executionErrors: number;
  gradingErrors: number;
  usage: Usage;
  judgeUsage: Usage;
  latencySamples: number;
  p50DurationMs?: number;
  p95DurationMs?: number;
}
export interface EvalBatchSummary extends EvalBatch {
  metricsByAttempt?: EvalAttemptMetrics[];
  missingRunSummaries?: number;
}
export interface RecordedEvalAttempt {
  id: string;
  jobId: string;
  agentId?: string;
  sourceSessionId: string;
  status: "queued" | "running" | "evaluated" | "eval_error";
  requestedAt: string;
  startedAt?: string;
  finishedAt?: string;
  runId?: string;
  error?: string;
}
export interface RecordedSessionEvaluation {
  status: RecordedEvalAttempt["status"] | "not_evaluated";
  attemptCount: number;
  latestAttempt?: RecordedEvalAttempt;
  latestCompleted?: EvalRunSummary;
}
export interface RecordedSession {
  sessionId: string;
  agentId: string;
  userPrompt: string;
  startedAt: string;
  completedAt?: string;
  status: "completed" | "error" | "failed";
  sources: Array<"telemetry" | "cosmos">;
  evaluation: RecordedSessionEvaluation;
}
export interface RecordedSessionsResponse {
  sessions: RecordedSession[];
  warnings: string[];
  timezone: string;
  busy: boolean;
}
export interface RecordedSessionHistory {
  attempts: Array<RecordedEvalAttempt & { run?: EvalRunSummary }>;
}
