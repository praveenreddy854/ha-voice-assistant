import { z } from "zod";
import { needsActionConfirmation, reviewHAAction } from "../../assistantPolicy";
import {
  callHAServiceDirect,
  executeHACommand,
  fetchAllStates,
  type HAExecutionOptions,
} from "../../ha";
import { getActiveSessionId, trackToolResult } from "../../tracing/agentTraceStore";
import type { HassServiceCommand, HassState } from "../../types/ha";
import type { AgentToolExecutionOptions, ToolDefinition } from "../core/agentLoop";
import { getSceneRoutineRun, type SceneRoutineRun } from "./run";

interface ToolResult {
  success: boolean;
  message: string;
  items?: Array<{ entityId: string; kind: string; name: string; available: boolean }>;
}

const listSchema = z.object({});
const actionsSchema = z
  .array(z.string().trim().min(1))
  .min(1)
  .max(10)
  .describe("One plain-English device command per action, e.g. 'lock the front door'.");
const activateSchema = z.object({
  entityId: z
    .string()
    .regex(/^(?:scene|script)\./)
    .describe("Exact entityId returned by list_scenes_and_scripts."),
  actions: actionsSchema.optional().describe("Any additional actions the user requests with this activation."),
});
const routineSchema = z.object({ actions: actionsSchema });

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
  { entityId, actions }: z.infer<typeof activateSchema>,
  options: HAExecutionOptions
): Promise<ToolResult> {
  const run = getSceneRoutineRun();
  const states = await fetchAllStates(options);
  const available = states.filter((state) => /^(?:scene|script)\./.test(state.entity_id));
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
  const explicitIds = new Set<string>(request.match(/\b(?:scene|script)\.[a-z0-9_]+\b/g));
  const specified = explicitIds.has(entityId) || (
    new RegExp(`\\b${kind}\\b`).test(request) &&
    twins.every((state) => kindOf(state) !== kind && !explicitIds.has(state.entity_id))
  );
  if (twins.length > 0 && !specified) {
    return {
      success: false,
      message: `Several entries are named "${name}": ${[target, ...twins].map((state) => state.entity_id).join(", ")}. Nothing was activated. Which one should I activate?`,
    };
  }
  const activation = { url_path: `${kind}/turn_on`, entity_id: entityId };
  if (actions) return runRoutine({ actions }, options, activation);

  const statesById = new Map(states.map((state) => [state.entity_id, state]));
  const refusal = await run.authorize([reviewHAAction(activation, target, statesById)]);
  if (refusal) return { success: false, message: refusal };

  const result = await callHAServiceDirect(kind, "turn_on", entityId, undefined, options);
  return result.success
    ? { success: true, message: `Home Assistant accepted the ${kind} "${name}"; resulting device states have not been verified.` }
    : { success: false, message: `The request for the ${kind} "${name}" failed. ${result.message}` };
}

async function runRoutine(
  { actions }: z.infer<typeof routineSchema>,
  options: HAExecutionOptions,
  beforePlan?: HassServiceCommand
): Promise<ToolResult> {
  const run = getSceneRoutineRun();
  const confirmAll = actions.some(needsActionConfirmation);
  const { success, message } = await executeHACommand(actions.join("; "), undefined, {
    ...options,
    beforePlan,
    continueOnFailure: true,
    authorize: (reviews) =>
      run.authorize(confirmAll ? reviews.map((review) => ({ ...review, needsConfirmation: true })) : reviews),
  });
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
      "Activate one scene or script returned by list_scenes_and_scripts, with any requested additional actions. The server authorizes the complete plan before sending any request.",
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
  let effectRun: SceneRoutineRun | undefined;
  try {
    const tool = TOOLS[toolName as keyof typeof TOOLS];
    if (!tool) throw new Error(`Unknown scene or routine tool: ${toolName}`);
    const executionOptions = {
      abortSignal: options?.abortSignal,
      pauseGate: options?.context.pauseGate,
    };
    if (toolName === "list_scenes_and_scripts") {
      result = await tool.execute(args, executionOptions);
    } else {
      const run = getSceneRoutineRun();
      if (run.attempted) {
        result = { success: false, message: "An action plan was already attempted in this request. Do not repeat it." };
      } else {
        run.attempted = true;
        effectRun = run;
        result = await tool.execute(args, executionOptions);
      }
    }
  } catch (error) {
    if (options?.abortSignal?.aborted) throw error;
    result = {
      success: false,
      message: effectRun
        ? "Home Assistant could not prepare or complete the scene or routine."
        : `${toolName} failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  effectRun?.outcomes.push(result);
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
