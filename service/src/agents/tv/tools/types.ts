import { z } from "zod";

export interface TargetResolutionState {
  unresolvedDeviceNames: Set<string>;
}

export const screenRegionSchema = z.object({
  left: z.number().min(0).max(0.95),
  top: z.number().min(0).max(0.95),
  width: z.number().min(0.05).max(1),
  height: z.number().min(0.05).max(1),
}).optional().describe(
  "Enlarge only this part of the camera frame, as fractions (0-1) of the FULL frame. Set it to the TV screen's bounds, plus a small margin, when the TV is small or hard to read. Omit for the full frame."
);

export interface ToolExecutionContext {
  /** When the last tool that can change the camera image finished. */
  screenChangedAt?: number;
  targetResolution?: TargetResolutionState;
  homeAssistantUrl: string;
  homeAssistantToken: string;
  screenshotBase64?: string;
  screenshotContentType?: string;
  sessionId?: string;
  activeAgent?: "tv" | "navigation";
  /** Cancellation token for the currently active agent run. */
  abortSignal?: AbortSignal;
  /** Cooperative checkpoint that waits while the current run is paused. */
  waitIfPaused?: () => Promise<void>;
  /** The user's original request — used by validate_screen and background monitor. */
  userPrompt?: string;
}

export const toolExecutionResultSchema = z.object({
  observation: z.string(),
  needsScreenshot: z.boolean(),
  toolSuccess: z.boolean().optional(),
  appUiContext: z.object({
    appName: z.string().optional(),
    layoutType: z.string().optional(),
    selectionPosition: z.string().optional(),
    navigationLandmarks: z.array(z.string()).optional(),
  }).optional(),
});

export type ToolExecutionResult = z.infer<typeof toolExecutionResultSchema>;

/** Definition shape exported by each tool file. */
export interface TvToolDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodType;
  /** If true, the tool breaks the agent loop for external input (e.g. screenshot). */
  needsExternalInput?: boolean;
  execute: (args: any, context: ToolExecutionContext) => Promise<ToolExecutionResult>;
}
