import { AsyncLocalStorage } from "node:async_hooks";
import type { HAAuthorizer } from "../../assistantPolicy";

/** Per-request state supplied by the voice or text channel that started the run. */
export interface SceneRoutineRun {
  request: string;
  authorize: HAAuthorizer;
  /** Effects already tried, so a model retry cannot repeat device actions. */
  attempted: Set<string>;
  outcomes: Array<{ success: boolean; message: string }>;
}

const runs = new AsyncLocalStorage<SceneRoutineRun>();

export const withSceneRoutineRun = <T>(run: SceneRoutineRun, callback: () => T): T =>
  runs.run(run, callback);

export function getSceneRoutineRun(): SceneRoutineRun {
  const run = runs.getStore();
  if (!run) throw new Error("Scenes and routines need a channel that can confirm protected actions.");
  return run;
}
