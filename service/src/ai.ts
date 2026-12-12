import { createAzure } from "@ai-sdk/azure";
import { generateText } from "ai";
import { parseModelSettings, reasoningSettings, samplingSettings, type ReasoningEffort } from "./modelSettings";
import { AZURE_OPENAI_API_VERSION } from "./config";
import { azureResource } from "./azureResource";

const providers = new Map<string, ReturnType<typeof createAzure>>();

export function azureProviderFor(resourceOverride?: string) {
  const { resourceName, apiKey } = azureResource(resourceOverride);
  let provider = providers.get(resourceName);
  if (!provider) {
    provider = createAzure({ apiKey, resourceName, apiVersion: AZURE_OPENAI_API_VERSION });
    providers.set(resourceName, provider);
  }
  return provider;
}

// ============================================================================
// Retry Helper
// ============================================================================

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

function isRetryable(error: any): boolean {
  if (error?.status && RETRYABLE_STATUS_CODES.has(error.status)) return true;
  const msg = error?.message ?? "";
  return (
    error?.code === "ECONNRESET" ||
    error?.code === "ETIMEDOUT" ||
    msg.includes("timeout") ||
    msg.includes("network")
  );
}

async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 2,
  baseDelay = 500,
  abortSignal?: AbortSignal
): Promise<T> {
  let lastError: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      abortSignal?.throwIfAborted();
      return await fn();
    } catch (error: any) {
      lastError = error;
      abortSignal?.throwIfAborted();
      if (attempt === maxRetries || !isRetryable(error)) break;
      const delay = Math.min(baseDelay * Math.pow(2, attempt) * (1 + Math.random() * 0.1), 5000);
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(abortSignal?.reason ?? new Error("Operation aborted"));
        };
        const timer = setTimeout(() => {
          abortSignal?.removeEventListener("abort", onAbort);
          resolve();
        }, delay);
        if (abortSignal?.aborted) {
          onAbort();
          return;
        }
        abortSignal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
  throw lastError;
}

// ============================================================================
// Core Functions
// ============================================================================

/**
 * Generate a plain text completion.
 */
export async function generateCompletion(params: {
  model: string;
  resourceName?: string;
  reasoningEffort?: ReasoningEffort;
  messages: Array<{ role: string; content: string }>;
  maxTokens?: number;
  temperature?: number;
  abortSignal?: AbortSignal;
}): Promise<string> {
  const model = parseModelSettings(params.model);
  const reasoningEffort = params.reasoningEffort ?? model?.reasoningEffort;
  return withRetry(async () => {
    const result = await generateText({
      model: azureProviderFor(params.resourceName ?? model?.resourceName)(model?.model ?? ""),
      messages: params.messages as any,
      abortSignal: params.abortSignal,
      maxOutputTokens: params.maxTokens ?? 1000,
      ...reasoningSettings(reasoningEffort),
      ...samplingSettings(model?.model ?? "", params.temperature, reasoningEffort),
    });
    return result.text;
  }, 2, 500, params.abortSignal);
}

/**
 * Generate a completion and parse the result as JSON.
 */
export async function generateJsonCompletion<T>(params: {
  model: string;
  resourceName?: string;
  reasoningEffort?: ReasoningEffort;
  messages: Array<{ role: string; content: string }>;
  maxTokens?: number;
  temperature?: number;
}): Promise<T> {
  const text = await generateCompletion(params);
  return JSON.parse(text) as T;
}

/**
 * Perform a vision analysis using a base64-encoded image.
 */
export async function generateVisionText(params: {
  model: string;
  resourceName?: string;
  reasoningEffort?: ReasoningEffort;
  prompt: string;
  imageBase64: string;
  imageContentType: string;
  maxTokens?: number;
  temperature?: number;
}): Promise<string> {
  const model = parseModelSettings(params.model);
  const reasoningEffort = params.reasoningEffort ?? model?.reasoningEffort;
  return withRetry(async () => {
    const result = await generateText({
      model: azureProviderFor(params.resourceName ?? model?.resourceName)(model?.model ?? ""),
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: params.prompt },
            {
              type: "file",
              data: { type: "data", data: params.imageBase64 },
              mediaType: params.imageContentType as
                | "image/jpeg"
                | "image/png"
                | "image/gif"
                | "image/webp",
            },
          ],
        },
      ],
      maxOutputTokens: params.maxTokens ?? 500,
      ...reasoningSettings(reasoningEffort),
      ...samplingSettings(model?.model ?? "", params.temperature, reasoningEffort),
    });
    return result.text;
  });
}
