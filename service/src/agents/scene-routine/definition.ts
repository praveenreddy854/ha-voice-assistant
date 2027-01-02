import fs from "fs";
import path from "path";
import type { AgentDefinition } from "../core/types";
import {
  SCENE_ROUTINE_AGENT_DESCRIPTION,
  SCENE_ROUTINE_AGENT_MAX_ITERATIONS,
  SCENE_ROUTINE_AGENT_NAME,
} from "./constants";
import {
  SCENE_ROUTINE_TOOLS,
  executeSceneRoutineTool,
  getSceneRoutineToolActionSummary,
} from "./tools";

export const sceneRoutineAgentDefinition: AgentDefinition = {
  agentType: "scene_routine",
  name: SCENE_ROUTINE_AGENT_NAME,
  description: SCENE_ROUTINE_AGENT_DESCRIPTION,
  systemPrompt: fs.readFileSync(
    path.join(__dirname, "..", "..", "prompts", "SCENEROUTINE.md"),
    "utf8"
  ),
  tools: SCENE_ROUTINE_TOOLS,
  maxIterations: SCENE_ROUTINE_AGENT_MAX_ITERATIONS,

  async buildInitialMessage(userPrompt) {
    return userPrompt;
  },

  async executeTool(toolName, args) {
    const result = await executeSceneRoutineTool(toolName, args);
    return { observation: result.message, toolSuccess: result.success };
  },

  getToolActionSummary: getSceneRoutineToolActionSummary,

  buildToolContext() {
    return {};
  },
};
