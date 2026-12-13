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

/** Trusted CLI overrides may specify a resource. HTTP submissions cannot override the resource. */
export function evalModelOverride(value: string): string {
  const settings = parseModelSettings(value, "evaluation model");
  if (!settings || !/^[a-zA-Z0-9._-]+$/.test(settings.model)) throw new Error("Invalid evaluation deployment");
  if (settings.resourceName) settings.resourceName = settings.resourceName.toLowerCase();
  return modelIdentity(settings);
}

/** Eval overrides must resolve to an Azure deployment identifier. */
export function isValidModelOverride(value: string): boolean {
  try {
    const settings = parseModelSettings(value);
    return !!settings && !settings.resourceName && /^[a-zA-Z0-9._-]+$/.test(settings.model);
  } catch { return false; }
}

export function resolveModelSettings(value: string | undefined, reasoningEffort?: ReasoningEffort, setting = "model"): ModelSettings | undefined {
  const settings = parseModelSettings(value, setting);
  if (!settings) return undefined;
  return { ...settings, reasoningEffort: reasoningEffort ?? settings.reasoningEffort };
}

export const formatModelSettingsIdentity = modelIdentity;

export function modelSettingsIdentity(value: string | undefined, reasoningEffort?: ReasoningEffort, setting = "model"): string | undefined {
  const settings = resolveModelSettings(value, reasoningEffort, setting);
  return settings && formatModelSettingsIdentity(settings);
}

export function reasoningSettings(reasoningEffort?: ReasoningEffort) {
  // Azure deployment aliases may hide the model family from the SDK. An explicit
  // effort must reach the deployment even when its name is not recognized.
  return reasoningEffort === undefined ? {} : {
    providerOptions: { azure: { reasoningEffort, forceReasoning: true } },
  };
}

// Only infer reasoning from known families; GPT chat variants have smaller output caps.
function isReasoningModel(model: string): boolean {
  const gpt = /^gpt-(\d+)(?:\.\d+)?(?:-(.+))?$/.exec(model);
  const chat = /^chat(?:-|$)/.test(gpt?.[2] ?? "");
  return /^o\d+(?:-|$)/.test(model) || (!!gpt && Number(gpt[1]) >= 5 && !chat);
}

export function samplingSettings(model: string, temperature?: number, reasoningEffort?: ReasoningEffort): { temperature?: number } {
  return temperature != null && !isReasoningModel(model) && reasoningEffort === undefined ? { temperature } : {};
}

export function outputTokenBudget(model: string, visibleTokens: number, reasoningEffort?: ReasoningEffort): number {
  const usesReasoning = reasoningEffort === undefined ? isReasoningModel(model) : reasoningEffort !== "none";
  // Azure counts hidden reasoning against the same cap and recommends 25K of headroom.
  return usesReasoning ? visibleTokens + 25_000 : visibleTokens;
}
