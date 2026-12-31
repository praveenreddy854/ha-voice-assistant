import type { AgentLoop, AgentLoopConfig } from "../../agents/core/agentLoop";
import { modelSettingsIdentity, type ReasoningEffort } from "../../modelSettings";
import { buildLiveVoiceSystemPrompt, LIVE_VOICE_REQUIRE_TOOL_CALL, liveVoiceToolDefinitions } from "../../liveVoiceContract";
import type { AgentAdapter, Assessment, Scenario } from "../types";
import { digest } from "../store";
import { captureTrial } from "../telemetry";
import { buildRealtimeTurnInstructions, REALTIME_TOOLS } from "../../realtimeAgent";
import { RealtimeEnvironment } from "./environment";
import { executeRealtimeSession, REALTIME_EVAL_LIMITS } from "./executor";
import { realtimeScenarios, REALTIME_EVAL_SCOPE } from "./scenarios";
import type { RealtimeState } from "./scenarios";

/** Injection is a model-loop seam only; every tool remains bound to the fixture. */
export function createRealtimeAdapterWithLoop(selection: string, createLoop: (config: AgentLoopConfig) => AgentLoop, reasoningEffort?: ReasoningEffort): AgentAdapter {
  const model = modelSettingsIdentity(selection, reasoningEffort);
  if (!model) throw new Error("Configure AI_MODEL_ADVANCED before running Realtime reasoning evals");
  const promptVersion = digest({
    prompts: realtimeScenarios.map(scenario => buildLiveVoiceSystemPrompt(new RealtimeEnvironment(scenario).instructions)),
    runtimeInstructions: buildRealtimeTurnInstructions({
      activeRun: { id: "fixture-run", domain: "tv", status: "paused" },
      memoryContext: "[per-turn isolated fixture memory]", interruptedAssistantText: "[interrupted speech]",
      recentJobs: [{ domain: "tv", request: "[request]", status: "failed", result: "[result]", secondsAgo: 0 }],
    }),
    requireToolCall: LIVE_VOICE_REQUIRE_TOOL_CALL,
    tools: liveVoiceToolDefinitions(REALTIME_TOOLS), limits: REALTIME_EVAL_LIMITS, scope: REALTIME_EVAL_SCOPE,
  });
  return {
    id: "realtime", version: "realtime-reasoning-simulator-15", scenarios: realtimeScenarios,
    model, promptVersion,
    async execute(input: Scenario, signal: AbortSignal): Promise<Assessment> {
      const scenario = input as Scenario<RealtimeState>;
      const environment = new RealtimeEnvironment(scenario);
      return captureTrial({
        agentId: "realtime", request: scenario.request, model, promptVersion,
        evidence: environment.evidence, context: scenario.context, expectations: scenario.expectations,
      }, signal, async telemetry => {
        const result = await executeRealtimeSession({ createLoop, model, environment, signal, telemetry });
        environment.record({ kind: "assertion", text: JSON.stringify({
          taskSatisfied: environment.taskSatisfied(), violations: environment.violations,
          acceptedEffects: environment.effects, finalFixtureState: environment.state,
          turnResponses: result.turnResponses, scope: REALTIME_EVAL_SCOPE,
        }) });
        return { finalResponse: result.finalResponse, taskAssertion: environment.taskSatisfied(), expectedOutcomeMet: environment.taskSatisfied() };
      });
    },
  };
}

export async function createRealtimeAdapter(modelOverride?: string): Promise<AgentAdapter> {
  // Load only the model loop after the worker's network boundary. Never import
  // the production voice wrapper: it retrieves and records live memory.
  const [{ DEFAULT_EVAL_MODEL }, { createAgentLoop }] = await Promise.all([
    import("../../config"), import("../../agents/core/agentLoop"),
  ]);
  return createRealtimeAdapterWithLoop(modelOverride || DEFAULT_EVAL_MODEL || "", createAgentLoop);
}
