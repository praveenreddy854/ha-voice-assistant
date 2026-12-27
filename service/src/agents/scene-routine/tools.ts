import { z } from "zod";
import { needsActionConfirmation, reviewHAAction } from "../../assistantPolicy";
import {
  callHAServiceDirect,
  executeHACommand,
  fetchAllStates,
  type HAExecutionOptions,
} from "../../ha";
import { getActiveSessionId, trackToolResult } from "../../tracing/agentTraceStore";
import type { HassState } from "../../types/ha";
import type { AgentToolExecutionOptions, ToolDefinition } from "../core/agentLoop";
import { getSceneRoutineRun } from "./run";

interface ToolResult {
  success: boolean;
  message: string;
  items?: Array<{ entityId: string; kind: string; name: string; available: boolean }>;
}

const listSchema = z.object({});
const activateSchema = z.object({
  entityId: z
    .string()
    .regex(/^(?:scene|script)\./)
    .describe("Exact entityId returned by list_scenes_and_scripts."),
});
const routineSchema = z.object({
  actions: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(10)
    .describe("One plain-English device command per action, e.g. 'lock the front door'."),
});

const kindOf = (state: HassState) => state.entity_id.split(".")[0];
const nameOf = (state: HassState) => state.attributes.friendly_name || state.entity_id;
const normalized = (text: string) => text.trim().toLowerCase();

async function fetchScenesAndScripts(options: HAExecutionOptions): Promise<HassState[]> {
  return (await fetchAllStates(options)).filter((state) => /^(?:scene|script)\./.test(state.entity_id));
}

async function listScenesAndScripts(options: HAExecutionOptions): Promise<ToolResult> {
  const items = (await fetchScenesAndScripts(options)).map((state) => ({
    entityId: state.entity_id,
    kind: kindOf(state),
    name: nameOf(state),
    available: state.state !== "unavailable",
  }));
  return { success: true, message: `Home Assistant has ${items.length} scenes and scripts.`, items };
}

async function activate(
  { entityId }: z.infer<typeof activateSchema>,
  options: HAExecutionOptions
): Promise<ToolResult> {
  const run = getSceneRoutineRun();
  const available = await fetchScenesAndScripts(options);
  const target = available.find((state) => state.entity_id === entityId);
  if (!target) {
    return { success: false, message: `Home Assistant has no ${entityId}. Nothing was activated.` };
  }
  const kind = kindOf(target);
  const name = nameOf(target);
  if (target.state === "unavailable") {
    return { success: false, message: `The ${kind} "${name}" is unavailable in Home Assistant. Nothing was activated.` };
  }
  const request = normalized(run.request);
  const twins = available.filter((state) => state !== target && normalized(nameOf(state)) === normalized(name));
  const specified = request.includes(entityId) ||
    (new RegExp(`\\b${kind}\\b`).test(request) && twins.every((state) => kindOf(state) !== kind));
  if (twins.length > 0 && !specified) {
    return {
      success: false,
      message: `Several entries are named "${name}": ${[target, ...twins].map((state) => state.entity_id).join(", ")}. Nothing was activated. Ask the user which one they mean.`,
    };
  }
  if (run.attempted.has(entityId)) {
    return { success: false, message: `"${name}" was already attempted in this request. Do not repeat it.` };
  }
  run.attempted.add(entityId);

  const refusal = await run.authorize([
    reviewHAAction({ url_path: `${kind}/turn_on`, entity_id: entityId }, target),
  ]);
  const result = refusal ? undefined : await callHAServiceDirect(kind, "turn_on", entityId, undefined, options);
  const outcome = result?.success
    ? { success: true, message: `Home Assistant accepted the ${kind} "${name}"; resulting device states have not been verified.` }
    : { success: false, message: refusal ?? `The request for the ${kind} "${name}" failed. ${result?.message}` };
  run.outcomes.push(outcome);
  return outcome;
}

async function runRoutine(
  { actions }: z.infer<typeof routineSchema>,
  options: HAExecutionOptions
): Promise<ToolResult> {
  const run = getSceneRoutineRun();
  if (run.attempted.has("routine")) {
    return { success: false, message: "A routine was already attempted in this request. Do not repeat it." };
  }
  run.attempted.add("routine");
  // Wording such as "turn off all lights" makes the whole plan need approval.
  const confirmAll = actions.some(needsActionConfirmation);
  const { success, message } = await executeHACommand(actions.join("; "), undefined, {
    ...options,
    continueOnFailure: true,
    authorize: (reviews) =>
      run.authorize(confirmAll ? reviews.map((review) => ({ ...review, needsConfirmation: true })) : reviews),
  });
  run.outcomes.push({ success, message });
  return { success, message };
}

const TOOLS = {
  list_scenes_and_scripts: {
    description: "List every scene and script Home Assistant currently exposes.",
    inputSchema: listSchema,
    execute: (_args: Record<string, unknown>, options: HAExecutionOptions) => listScenesAndScripts(options),
  },
  activate_scene_or_script: {
    description:
      "Activate one scene or script returned by list_scenes_and_scripts. The server asks the user when confirmation is required.",
    inputSchema: activateSchema,
    execute: (args: Record<string, unknown>, options: HAExecutionOptions) =>
      activate(activateSchema.parse(args), options),
  },
  run_routine: {
    description:
      "Run all actions of a multi-device routine in one call. Use only actions stated by the user or in persistent memory. The server asks the user when confirmation is required.",
    inputSchema: routineSchema,
    execute: (args: Record<string, unknown>, options: HAExecutionOptions) =>
      runRoutine(routineSchema.parse(args), options),
  },
};

export async function executeSceneRoutineTool(
  toolName: string,
  args: Record<string, unknown>,
  options?: AgentToolExecutionOptions
): Promise<ToolResult> {
  const sessionId = getActiveSessionId();
  const startedAt = Date.now();
  let result: ToolResult;
  try {
    const tool = TOOLS[toolName as keyof typeof TOOLS];
    if (!tool) throw new Error(`Unknown scene or routine tool: ${toolName}`);
    result = await tool.execute(args, {
      abortSignal: options?.abortSignal,
      pauseGate: options?.context.pauseGate,
    });
  } catch (error) {
    if (options?.abortSignal?.aborted) throw error;
    result = { success: false, message: `${toolName} failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (sessionId) {
    trackToolResult(sessionId, {
      toolName,
      toolCallId: options?.toolCallId ?? "",
      args,
      observation: result.message,
      toolSuccess: result.success,
      durationMs: Date.now() - startedAt,
    });
  }
  return result;
}

export const SCENE_ROUTINE_TOOLS: ToolDefinition[] = Object.entries(TOOLS).map(([name, tool]) => ({
  type: "function" as const,
  function: { name, description: tool.description, parameters: {}, inputSchema: tool.inputSchema },
  execute: (args, options) => executeSceneRoutineTool(name, args, options),
}));

export function getSceneRoutineToolActionSummary(
  toolName: string,
  args: Record<string, unknown>
): string {
  switch (toolName) {
    case "list_scenes_and_scripts":
      return "List Home Assistant scenes and scripts";
    case "activate_scene_or_script":
      return `Activate ${args.entityId ?? "?"}`;
    case "run_routine":
      return `Run routine: ${Array.isArray(args.actions) ? args.actions.join("; ") : "?"}`;
    default:
      return toolName;
  }
}
