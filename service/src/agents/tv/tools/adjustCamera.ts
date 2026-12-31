import { z } from "zod";
import { TvToolDefinition, ToolExecutionContext, ToolExecutionResult } from "./types";
import { executeHACommand } from "../../../ha";

export const inputSchema = z.object({
  request: z.string().trim().min(1).describe(
    "Plain-English camera movement naming the camera and the preset or direction (e.g., 'Move the den camera to its TV preset'). Camera positioning only."
  ),
  reason: z.string().describe("Why the camera view needs to change."),
});

export type AdjustCameraInput = z.infer<typeof inputSchema>;

async function execute(
  args: AdjustCameraInput,
  context: ToolExecutionContext
): Promise<ToolExecutionResult> {
  const { request } = inputSchema.parse(args);
  // The Home Assistant command path applies saved camera guidance (presets,
  // settling time, guard position), so none of it is duplicated here.
  const result = await executeHACommand(
    `Camera positioning only; do not control any other device. ${request}`,
    undefined,
    {
      abortSignal: context.abortSignal,
      pauseGate: context.waitIfPaused ? { waitIfPaused: context.waitIfPaused } : undefined,
    }
  );
  return {
    observation: result.success
      ? "Camera movement accepted by Home Assistant. Framing is not verified; call get_latest_screenshot to check that the TV screen is visible."
      : `Camera was not adjusted: ${result.message} Call get_latest_screenshot; the current view may already show the TV.`,
    needsScreenshot: false,
    toolSuccess: result.success,
  };
}

export const definition: TvToolDefinition = {
  name: "adjust_camera",
  description:
    "Move the camera that provides TV screenshots, using its Home Assistant preset or pan/tilt controls. Use when a screenshot does not clearly show the TV screen, or when the user or memory says to position the camera first. Does not control the TV.",
  inputSchema,
  execute,
};
