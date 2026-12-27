import { APICallError, generateText } from "ai";
import { parseModelSettings, reasoningSettings } from "../modelSettings";
import { EvalExecutionError } from "./telemetry";
import type { ModelConfigurationError } from "./types";

/** Identify provider errors that every later request would repeat. Anything ambiguous returns undefined. */
export function modelConfigurationError(error: unknown): ModelConfigurationError | undefined {
  if (error instanceof EvalExecutionError) error = error.original;
  if (!APICallError.isInstance(error)) return undefined;
  const detail = (error.data as { error?: { code?: unknown } } | undefined)?.error;
  const code = String(detail?.code ?? "").toLowerCase(), status = error.statusCode;
  if (status === 401 || (status === 403 && code === "authenticationtypedisabled")) return "rejected_credentials";
  if (status === 404 && ["deploymentnotfound", "model_not_found"].includes(code)) return "missing_deployment";
  if ((status === 404 && /^resource not found/i.test(error.message)) ||
    (status === 400 && (code === "operationnotsupported" || /\bapi[- ]version\b/i.test(error.message)))) return "unsupported_api";
  return undefined;
}

/** Never include provider text: it can contain hostnames or credential fragments. */
export function describeModelConfigurationError(role: "judge" | "assessed", identity: string, kind: ModelConfigurationError): string {
  const model = `${role} model deployment "${parseModelSettings(identity)?.model}"`;
  return "Eval batch stopped: " + {
    missing_deployment: `the ${model} was not found. Create the deployment or correct the ${role} model setting.`,
    rejected_credentials: `the credentials for the ${model} were rejected. Check the API key and resource configured for it.`,
    unsupported_api: `the ${model} does not support the requested API. Check its model type and the configured API version.`,
  }[kind];
}

/** One minimal request using the same provider and settings as the judge and assessed agents. */
export async function checkModel(identity: string, signal: AbortSignal): Promise<void> {
  const settings = parseModelSettings(identity);
  const { azureProvider } = await import("../ai");
  await generateText({
    model: azureProvider(settings?.model ?? "", settings?.resourceName), ...reasoningSettings(settings?.reasoningEffort),
    // The Responses API accepts no fewer than 16 output tokens.
    prompt: "Reply OK.", maxOutputTokens: 16, abortSignal: signal, maxRetries: 0,
  });
}
