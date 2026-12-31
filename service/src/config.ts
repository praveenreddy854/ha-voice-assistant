import { MODEL_CATALOG, regionForDeployment } from "./modelCatalog";
import { azureResource, defaultResourceName } from "./azureResource";
import { registerLogSecret } from "./logSanitizer";
import { type ModelSettings, modelIdentity, parseModelSettings } from "./modelSettings";
import { loadEnvironment } from "./settings";

loadEnvironment();

// ============================================================================
// Azure OpenAI
// ============================================================================

export const AZURE_OPENAI_API_KEY = process.env.AZURE_OPENAI_API_KEY;

export const AZURE_OPENAI_RESOURCE_NAME = defaultResourceName();

export const AZURE_OPENAI_API_VERSION =
  process.env.AZURE_OPENAI_API_VERSION ?? "2025-01-01-preview";

// ============================================================================
// Three-Tier Model System
// ============================================================================

// A partial regional configuration must fail on the affected route, never cross regions.
export const regionalRouting = ["EUS", "EUS2"].some(region =>
  process.env["AZURE_OPENAI_RESOURCE_NAME_" + region]?.trim() || process.env["AZURE_OPENAI_API_KEY_" + region]?.trim());
const useLegacyModels = !regionalRouting;

export function foundryConnectionFor(model: string, override?: string, keyOverride?: string) {
  if (!regionalRouting || override) {
    const connection = azureResource(override, keyOverride);
    return { ...connection, hostname: connection.resourceName + ".openai.azure.com" };
  }
  const suffix = regionForDeployment(model).toUpperCase();
  const resourceVar = `AZURE_OPENAI_RESOURCE_NAME_${suffix}`;
  const keyVar = `AZURE_OPENAI_API_KEY_${suffix}`;
  const resourceName = process.env[resourceVar]?.trim();
  const apiKey = process.env[keyVar]?.trim();
  if (!resourceName || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(resourceName)) {
    throw new Error(`Configure ${resourceVar} with an Azure resource name, not a URL`);
  }
  if (!apiKey) throw new Error(`Configure ${keyVar} for this Foundry region`);
  return { resourceName, apiKey, hostname: `${resourceName.toLowerCase()}.openai.azure.com` };
}

// Inherit only explicit overrides. A missing tier still gets its own catalog default.
function legacyTier(name: string) {
  return useLegacyModels ? parseModelSettings(process.env[name], name) : undefined;
}
const nanoOverride = legacyTier("AI_MODEL_NANO");
const miniOverride = legacyTier("AI_MODEL_MINI") ?? nanoOverride;
const advancedOverride = legacyTier("AI_MODEL_ADVANCED") ?? miniOverride;
const nanoModel: ModelSettings = nanoOverride ?? MODEL_CATALOG.nano;
const miniModel: ModelSettings = miniOverride ?? MODEL_CATALOG.mini;
const advancedModel: ModelSettings = advancedOverride ?? MODEL_CATALOG.advanced;
const homeAssistantModel: ModelSettings = legacyTier("AI_MODEL_HOME_ASSISTANT") ?? advancedOverride ?? MODEL_CATALOG.homeAssistant;

export const AI_MODEL_NANO = nanoModel.model;
export const AI_MODEL_NANO_RESOURCE_NAME = nanoModel.resourceName;
export const AI_MODEL_NANO_REASONING_EFFORT = nanoModel.reasoningEffort;

export const AI_MODEL_MINI = miniModel.model;
export const AI_MODEL_MINI_RESOURCE_NAME = miniModel.resourceName;
export const AI_MODEL_MINI_REASONING_EFFORT = miniModel.reasoningEffort;

export const AI_MODEL_ADVANCED = advancedModel.model;
export const AI_MODEL_ADVANCED_RESOURCE_NAME = advancedModel.resourceName;
export const AI_MODEL_ADVANCED_REASONING_EFFORT = advancedModel.reasoningEffort;
// Keep evaluation cohorts distinct when the inherited resource or reasoning effort changes.
export const DEFAULT_EVAL_MODEL = modelIdentity(advancedModel);
export const OFFLINE_JUDGE = useLegacyModels
  ? process.env.OFFLINE_EVAL_JUDGE_MODEL || DEFAULT_EVAL_MODEL : modelIdentity(MODEL_CATALOG.offlineJudge);
export const ONLINE_JUDGE = useLegacyModels
  ? process.env.ONLINE_EVAL_JUDGE_MODEL || OFFLINE_JUDGE : modelIdentity(MODEL_CATALOG.onlineJudge);
export const ONLINE_REVIEWER = useLegacyModels
  ? process.env.ONLINE_EVAL_REVIEW_MODEL || ONLINE_JUDGE : modelIdentity(MODEL_CATALOG.onlineReviewer);

export const AI_MODEL_HOME_ASSISTANT = homeAssistantModel.model;
export const AI_MODEL_HOME_ASSISTANT_ID = modelIdentity(homeAssistantModel);
export const AI_MODEL_HOME_ASSISTANT_RESOURCE_NAME = homeAssistantModel.resourceName;
export const AI_MODEL_HOME_ASSISTANT_REASONING_EFFORT = homeAssistantModel.reasoningEffort;

const embeddingModel = parseModelSettings(process.env.EMBEDDING_MODEL, "EMBEDDING_MODEL");
export const EMBEDDING_MODEL = embeddingModel?.model ?? MODEL_CATALOG.embedding.model;
export const EMBEDDING_MODEL_RESOURCE_NAME = regionalRouting ? undefined : embeddingModel?.resourceName;

/** GPT Live voice deployment; client delegation uses the existing AI SDK models. */
const liveModel: ModelSettings & { apiKey?: string } = useLegacyModels
  ? parseModelSettings(process.env.AI_MODEL_LIVE, "AI_MODEL_LIVE") ?? MODEL_CATALOG.live
  : MODEL_CATALOG.live;
export const AI_MODEL_LIVE = liveModel.model;
export const AI_MODEL_LIVE_RESOURCE_NAME = liveModel.resourceName;
export const AI_MODEL_LIVE_API_KEY = liveModel.apiKey;
if (AI_MODEL_LIVE_API_KEY) registerLogSecret(AI_MODEL_LIVE_API_KEY);
export const GPT_LIVE_VOICE = process.env.GPT_LIVE_VOICE ?? "marin";

/** Legacy native Realtime evaluation settings; browser voice uses GPT Live. */
const realtimeModel = legacyTier("AI_MODEL_REALTIME");
export const AI_MODEL_REALTIME = realtimeModel?.model;
export const AI_MODEL_REALTIME_RESOURCE_NAME = realtimeModel?.resourceName;
const transcribeModel = legacyTier("AI_MODEL_TRANSCRIBE");
export const AI_MODEL_TRANSCRIBE = transcribeModel?.model ?? "whisper-1";
export const AI_MODEL_TRANSCRIBE_RESOURCE_NAME = transcribeModel?.resourceName;
export const AZURE_OPENAI_REALTIME_API_VERSION =
  process.env.AZURE_OPENAI_REALTIME_API_VERSION ?? "2025-04-01-preview";

// ============================================================================
// User / Location
// ============================================================================

export const USER_ADDRESS = process.env.USER_ADDRESS;

// ============================================================================
// Alexa custom skill
// ============================================================================

/** The Alexa endpoint is not mounted unless this is set. */
export const ALEXA_SKILL_ID = process.env.ALEXA_SKILL_ID?.trim();

// ============================================================================
// Azure Speech Service
// ============================================================================

export const SPEECH_KEY = process.env.AZURE_SPEECH_KEY;
export const SPEECH_REGION = process.env.AZURE_SPEECH_REGION || "eastus";

// ============================================================================
// Home Assistant
// ============================================================================

export const HOME_ASSISTANT_URL =
  process.env.HOME_ASSISTANT_URL || "http://homeassistant.local:8123";
export const HOME_ASSISTANT_TOKEN = process.env.HOME_ASSISTANT_TOKEN;

export const TV_REMOTE_ENTITY_ID = process.env.TV_REMOTE_ENTITY_ID;
export const TV_DEFAULT_WAIT_MS = Number.parseInt(
  process.env.TV_DEFAULT_WAIT_MS || "1500",
  10
);
/** Time for a change on the TV to reach a saved RTSP frame (stream delay plus sampling). */
export const RTSP_FRAME_DELAY_MS = Math.max(0, Number(process.env.RTSP_FRAME_DELAY_MS) || 0);
// Override HA's 400ms per-key default. Set a small positive value only if a
// particular device drops rapid key presses.
const remoteKeyDelay = Number(process.env.TV_REMOTE_KEY_DELAY_MS ?? "0");
export const TV_REMOTE_KEY_DELAY_MS = Number.isFinite(remoteKeyDelay)
  ? Math.max(0, Math.min(1000, remoteKeyDelay))
  : 0;
export const TV_AGENT_DEVICES = process.env.TV_AGENT_DEVICES
  ? process.env.TV_AGENT_DEVICES.split(",").map((d) => d.trim())
  : [];

// ============================================================================
// Azure Cosmos DB
// ============================================================================

export const AZURE_COSMOS_ENDPOINT = process.env.AZURE_COSMOS_ENDPOINT;
export const AZURE_COSMOS_KEY = process.env.AZURE_COSMOS_KEY;
export const AZURE_COSMOS_DATABASE = process.env.AZURE_COSMOS_DATABASE;
export const AZURE_COSMOS_CONTAINER = process.env.AZURE_COSMOS_CONTAINER;
export const AZURE_COSMOS_CRON_JOBS_CONTAINER =
  process.env.AZURE_COSMOS_CRON_JOBS_CONTAINER || "cron-jobs";
export const AZURE_COSMOS_TV_FLOW_CONTAINER =
  process.env.AZURE_COSMOS_TV_FLOW_CONTAINER;
export const AZURE_COSMOS_MEMORY_CONTAINER =
  process.env.AZURE_COSMOS_MEMORY_CONTAINER || "AgentMemory";
export const AZURE_COSMOS_SCHEDULED_TASKS_CONTAINER =
  process.env.AZURE_COSMOS_SCHEDULED_TASKS_CONTAINER || "scheduled-tasks";
export const AZURE_COSMOS_SCHEDULED_TASKS_HISTORY_CONTAINER =
  process.env.AZURE_COSMOS_SCHEDULED_TASKS_HISTORY_CONTAINER ||
  "scheduled-tasks-history";
export const DEVICE_STATE_LOG_CRON =
  process.env.DEVICE_STATE_LOG_CRON || "0 * * * *";

// ============================================================================
// Proactive Reminders (AI-driven, from device-state history)
// ============================================================================

export const PROACTIVE_REMINDERS_ENABLED =
  (process.env.PROACTIVE_REMINDERS_ENABLED ?? "true").toLowerCase() !== "false";

/** Runs at half past each hour by default, after the top-of-hour state log. */
export const PROACTIVE_REMINDERS_CRON =
  process.env.PROACTIVE_REMINDERS_CRON || "30 * * * *";

/** Minutes a device must stay on/open before it is worth a reminder. */
export const PROACTIVE_REMINDER_ON_MINUTES = Number.parseInt(
  process.env.PROACTIVE_REMINDER_ON_MINUTES || "180",
  10
);

// TV Flow Memory (RAG)
export const TV_FLOW_MEMORY_MIN_SIMILARITY = Number.parseFloat(
  process.env.TV_FLOW_MEMORY_MIN_SIMILARITY || "0.65"
);
export const TV_FLOW_MEMORY_TOP_K = Number.parseInt(
  process.env.TV_FLOW_MEMORY_TOP_K || "5",
  10
);

// Persistent Agent Memory
export const MEMORY_RETRIEVAL_TOP_K = Number.parseInt(
  process.env.MEMORY_RETRIEVAL_TOP_K || "5",
  10
);
export const MEMORY_RETRIEVAL_TIMEOUT_MS = Number.parseInt(
  process.env.MEMORY_RETRIEVAL_TIMEOUT_MS || "900",
  10
);
export const MEMORY_MIN_SIMILARITY = Number.parseFloat(
  process.env.MEMORY_MIN_SIMILARITY || "0.55"
);
export const MEMORY_CONSOLIDATION_ENABLED =
  (process.env.MEMORY_CONSOLIDATION_ENABLED ?? "true").toLowerCase() !== "false";
export const MEMORY_CONSOLIDATION_INTERVAL_MS = Number.parseInt(
  process.env.MEMORY_CONSOLIDATION_INTERVAL_MS || "60000",
  10
);
