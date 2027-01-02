/**
 * SceneRoutineAgent registration.
 * Importing this module registers the agent via side-effect.
 */

import { registerAgent } from "../core";
import { sceneRoutineAgentDefinition } from "./definition";

registerAgent(sceneRoutineAgentDefinition);

export { sceneRoutineAgentDefinition };
