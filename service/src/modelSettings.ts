import { z } from "zod";

export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];

export interface ModelSettings {
  model: string;
  resourceName?: string;
  reasoningEffort?: ReasoningEffort;
}

const deploymentName = z.string().trim().min(1).regex(/^[^\s,{}\[\]"']+$/);
const modelSettingsSchema = z.object({
  model: deploymentName,
  resourceName: z.string().trim().regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i).max(63).optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
}).strict();

// Only Live accepts credentials. Other model settings can appear in eval reports.
const liveSettingsSchema = modelSettingsSchema.extend({
  apiKey: z.string().trim().min(1).regex(/^[!-~]+$/).optional(),
});

/** A plain deployment name preserves the provider default; JSON configures explicit settings. */
export function parseModelSettings(value: string | undefined, setting: "AI_MODEL_LIVE"): z.infer<typeof liveSettingsSchema> | undefined;
export function parseModelSettings(value: string | undefined, setting?: string): ModelSettings | undefined;
export function parseModelSettings(value: string | undefined, setting = "model") {
  const live = setting === "AI_MODEL_LIVE";
  const text = value?.trim();
  if (!text) return undefined;
  const invalid = () => new Error(live
    ? 'AI_MODEL_LIVE must be a deployment name or JSON with "model" and optional "resourceName", "apiKey" and "reasoningEffort"'
    : `${setting} must be a deployment name or a JSON object with "model" and optional "resourceName" and "reasoningEffort" (${REASONING_EFFORTS.join(", ")}); unknown fields and CSV pairs are not supported`);
  if (!text.startsWith("{")) {
    const name = deploymentName.safeParse(text);
    if (!name.success) throw invalid();
    return { model: name.data };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { throw invalid(); }
  const settings = (live ? liveSettingsSchema : modelSettingsSchema).safeParse(parsed);
  if (!settings.success) throw invalid();
  return settings.data;
}

/** Stable eval identity. Only include non-secret settings from the actual request. */
export function modelIdentity({ model, resourceName, reasoningEffort }: ModelSettings): string {
  return resourceName || reasoningEffort ? JSON.stringify({ model, resourceName, reasoningEffort }) : model;
}

/** Trusted CLI overrides may specify a resource. HTTP submissions remain deployment-only. */
export function evalModelOverride(value: string): string {
  const settings = parseModelSettings(value, "evaluation model");
  if (!settings || !/^[a-zA-Z0-9._-]+$/.test(settings.model)) throw new Error("Invalid evaluation deployment");
  if (settings.resourceName) settings.resourceName = settings.resourceName.toLowerCase();
  return modelIdentity(settings);
}

export function reasoningSettings(reasoningEffort?: ReasoningEffort) {
  // Azure deployment aliases may hide the model family from the SDK. An explicit
  // effort must reach the deployment even when its name is not recognized.
  return reasoningEffort === undefined ? {} : {
    providerOptions: { azure: { reasoningEffort, forceReasoning: true } },
  };
}

// Match the installed OpenAI provider's reasoning-family defaults. Chat variants
// keep sampling support; Azure deployment aliases without a known family retain
// their caller-supplied settings.
export function samplingSettings(model: string, temperature?: number, reasoningEffort?: ReasoningEffort): { temperature?: number } {
  const gpt = /^gpt-(\d+)(?:\.\d+)?(?:-(.+))?$/.exec(model);
  const chat = /^gpt-\d+-chat(?:-|$)/.test(model);
  const reasoning = /^o\d+(?:-|$)/.test(model) || (!!gpt && Number(gpt[1]) >= 5 && !chat);
  return temperature != null && !reasoning && reasoningEffort === undefined ? { temperature } : {};
}
