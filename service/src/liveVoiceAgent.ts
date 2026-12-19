import { randomUUID } from "node:crypto";
import { AI_MODEL_ADVANCED, AI_MODEL_ADVANCED_RESOURCE_NAME, AI_MODEL_ADVANCED_REASONING_EFFORT } from "./config";
import { createAgentLoop, type ToolDefinition } from "./agents/core/agentLoop";
import { getPromptMemoryContext, recordMemoryInteraction } from "./memory";
import { addEvent, addLLMStep, completeTrace, createTrace, trackToolResult, withTraceSession } from "./tracing/agentTraceStore";
import type { LiveDelegationRequest } from "./liveDelegation";
import { withRequestContext } from "./requestContext";
import { buildLiveVoiceSystemPrompt, LIVE_VOICE_MAX_ITERATIONS, LIVE_VOICE_REQUIRE_TOOL_CALL, liveVoiceToolDefinitions, type LiveVoiceTool } from "./liveVoiceContract";
export type { LiveVoiceTool } from "./liveVoiceContract";

/** Use the same AI SDK loop as the specialists, with browser voice history. */
export async function runLiveVoiceAgent(
  request: LiveDelegationRequest,
  instructions: string,
  tools: LiveVoiceTool[],
  execute: (name: string, args: Record<string, unknown>) => Promise<string>
): Promise<string> {
  return withRequestContext(request.receivedAt || new Date().toISOString(), () => runVoiceRequest(request, instructions, tools, execute));
}

async function runVoiceRequest(
  request: LiveDelegationRequest,
  instructions: string,
  tools: LiveVoiceTool[],
  execute: (name: string, args: Record<string, unknown>) => Promise<string>
): Promise<string> {
  const memory = await getPromptMemoryContext({ query: request.command, agentType: "realtime" });
  request.signal.throwIfAborted();
  let traceId = "";
  const retain = (callback: () => void) => {
    try { callback(); } catch { console.error("[GPT Live] Voice evidence capture failed."); }
  };
  let toolQueue: Promise<unknown> = Promise.resolve();
  const definitions: ToolDefinition[] = liveVoiceToolDefinitions(tools).map((definition) => ({
    ...definition,
    execute: (args, options) => {
      const result = toolQueue.catch(() => {}).then(async () => {
        request.signal.throwIfAborted();
        const startedAt = Date.now();
        const toolCallId = options?.toolCallId ?? randomUUID();
        try {
          const output = await execute(definition.function.name, args);
          let failed = /^(?:confirmation_required|Missing |Search (?:error|failed)|Unknown tool:)/i.test(output);
          try {
            const parsed = JSON.parse(output);
            failed ||= parsed?.success === false || parsed?.ok === false;
          } catch { /* Search and confirmation results can be plain text. */ }
          retain(() => trackToolResult(traceId, { toolCallId, toolName: definition.function.name, args, observation: output, durationMs: Date.now() - startedAt, toolSuccess: !failed }));
          return output;
        } catch (error) {
          retain(() => trackToolResult(traceId, { toolCallId, toolName: definition.function.name, args, observation: error instanceof Error ? error.message : String(error), durationMs: Date.now() - startedAt, toolSuccess: false }));
          throw error;
        }
      });
      toolQueue = result;
      return result;
    },
  }));
  const loop = createAgentLoop({
    model: AI_MODEL_ADVANCED,
    resourceName: AI_MODEL_ADVANCED_RESOURCE_NAME,
    reasoningEffort: AI_MODEL_ADVANCED_REASONING_EFFORT,
    maxIterations: LIVE_VOICE_MAX_ITERATIONS,
    // Voice replies, including async acknowledgements, use complete_task.
    requireToolCall: LIVE_VOICE_REQUIRE_TOOL_CALL,
    systemPrompt: buildLiveVoiceSystemPrompt(instructions),
    tools: definitions,
    onStepFinish: (event) => retain(() => addLLMStep(traceId, {
      stepNumber: event.stepNumber,
      timestamp: new Date().toISOString(),
      finishReason: event.finishReason,
      requestModel: event.requestModel,
      reasoningEffort: event.reasoningEffort,
      modelSettingsId: event.modelSettingsId,
      responseModel: event.responseModel,
      responseId: event.responseId,
      provider: event.provider,
      ...event.usage,
      ...event.performance,
      text: event.text,
      toolCalls: event.toolCalls.map((call) => ({ toolName: call.toolName, toolCallId: call.toolCallId, args: call.args && typeof call.args === "object" && !Array.isArray(call.args) ? call.args as Record<string, unknown> : {}, actionSummary: "" })),
      messages: event.messages as Array<{ role: string; content: unknown }>,
      systemMessages: event.systemMessages,
    })),
  });
  const session = loop.createSession(request.command, request.history, memory ? [memory] : []);
  traceId = `realtime-${session.id}`;
  retain(() => {
    createTrace(traceId, "realtime", request.command);
    addEvent(traceId, "live.delegation.started", "GPT Live client delegation accepted", { delegationId: request.delegationId, evidenceScope: "AI SDK reasoning, tools, and application reply only; no raw audio or inferred speech completion. Async job acceptance is not device completion." });
  });
  try {
    const result = await withTraceSession(traceId, () => loop.run(session.id, request.signal));
    request.signal.throwIfAborted();
    if (result.type !== "complete") throw new Error(result.error || "The voice reasoning agent did not complete its request.");
    if (typeof result.message !== "string" || !result.message.trim()) {
      throw new Error("The voice reasoning agent completed without a user-facing reply.");
    }
    const message = result.message;
    retain(() => completeTrace(traceId, result.success !== false, message, "completed"));
    recordMemoryInteraction({ agentType: "realtime", userText: request.command, assistantText: message });
    return message;
  } catch (error) {
    retain(() => completeTrace(traceId, false, error instanceof Error ? error.message : String(error), "error"));
    throw error;
  } finally {
    loop.deleteSession(session.id);
  }
}
