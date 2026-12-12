import dotenv from "dotenv";
import { registerLogSecret } from "./logSanitizer";
import { modelIdentity, parseModelSettings } from "./modelSettings";

dotenv.config();

// ============================================================================
// Azure OpenAI
// ============================================================================

export const AZURE_OPENAI_API_KEY = process.env.AZURE_OPENAI_API_KEY;

function extractResourceName(endpoint?: string): string | undefined {
  if (!endpoint) return undefined;
  const match = endpoint.match(/https?:\/\/([^.]+)\.openai\.azure\.com/);
  return match?.[1];
}

export const AZURE_OPENAI_RESOURCE_NAME =
  process.env.AZURE_OPENAI_RESOURCE_NAME ??
  extractResourceName(process.env.AZURE_OPENAI_ENDPOINT);

export const AZURE_OPENAI_API_VERSION =
  process.env.AZURE_OPENAI_API_VERSION ?? "2025-01-01-preview";

// ============================================================================
// Three-Tier Model System
// ============================================================================

/** Nano: simple JSON extraction */
const nanoModel = parseModelSettings(process.env.AI_MODEL_NANO, "AI_MODEL_NANO");
export const AI_MODEL_NANO = nanoModel?.model;
export const AI_MODEL_NANO_RESOURCE_NAME = nanoModel?.resourceName;
export const AI_MODEL_NANO_REASONING_EFFORT = nanoModel?.reasoningEffort;

/** Mini: HA commands, vision helpers */
const miniModel = parseModelSettings(process.env.AI_MODEL_MINI, "AI_MODEL_MINI") ?? nanoModel;
export const AI_MODEL_MINI = miniModel?.model;
export const AI_MODEL_MINI_RESOURCE_NAME = miniModel?.resourceName;
export const AI_MODEL_MINI_REASONING_EFFORT = miniModel?.reasoningEffort;

/** Advanced: agent loops (TV agent, navigation, typing) */
const advancedModel = parseModelSettings(process.env.AI_MODEL_ADVANCED, "AI_MODEL_ADVANCED") ?? miniModel;
export const AI_MODEL_ADVANCED = advancedModel?.model;
export const AI_MODEL_ADVANCED_RESOURCE_NAME = advancedModel?.resourceName;
export const AI_MODEL_ADVANCED_REASONING_EFFORT = advancedModel?.reasoningEffort;
// Keep evaluation cohorts distinct when the inherited resource or reasoning effort changes.
export const DEFAULT_EVAL_MODEL = advancedModel && modelIdentity(advancedModel);

/** Device-command translation needs the same intent fidelity as voice reasoning. */
const homeAssistantModel = parseModelSettings(process.env.AI_MODEL_HOME_ASSISTANT, "AI_MODEL_HOME_ASSISTANT") ?? advancedModel;
export const AI_MODEL_HOME_ASSISTANT = homeAssistantModel?.model;
export const AI_MODEL_HOME_ASSISTANT_ID = homeAssistantModel && modelIdentity(homeAssistantModel);
export const AI_MODEL_HOME_ASSISTANT_RESOURCE_NAME = homeAssistantModel?.resourceName;
export const AI_MODEL_HOME_ASSISTANT_REASONING_EFFORT = homeAssistantModel?.reasoningEffort;

const embeddingModel = parseModelSettings(process.env.EMBEDDING_MODEL, "EMBEDDING_MODEL");
export const EMBEDDING_MODEL = embeddingModel?.model ?? "text-embedding-ada-002";
export const EMBEDDING_MODEL_RESOURCE_NAME = embeddingModel?.resourceName;

/** GPT Live voice deployment; client delegation uses the existing AI SDK models. */
const liveModel = parseModelSettings(process.env.AI_MODEL_LIVE, "AI_MODEL_LIVE");
export const AI_MODEL_LIVE = liveModel?.model ?? "gpt-live-1";
export const AI_MODEL_LIVE_RESOURCE_NAME = liveModel?.resourceName;
export const AI_MODEL_LIVE_API_KEY = liveModel?.apiKey;
if (AI_MODEL_LIVE_API_KEY) registerLogSecret(AI_MODEL_LIVE_API_KEY);
export const GPT_LIVE_VOICE = process.env.GPT_LIVE_VOICE ?? "marin";

/** Legacy native Realtime evaluation settings; browser voice uses GPT Live. */
const realtimeModel = parseModelSettings(process.env.AI_MODEL_REALTIME, "AI_MODEL_REALTIME");
export const AI_MODEL_REALTIME = realtimeModel?.model;
export const AI_MODEL_REALTIME_RESOURCE_NAME = realtimeModel?.resourceName;
const transcribeModel = parseModelSettings(process.env.AI_MODEL_TRANSCRIBE, "AI_MODEL_TRANSCRIBE");
export const AI_MODEL_TRANSCRIBE = transcribeModel?.model ?? "whisper-1";
export const AI_MODEL_TRANSCRIBE_RESOURCE_NAME = transcribeModel?.resourceName;
export const AZURE_OPENAI_REALTIME_API_VERSION =
  process.env.AZURE_OPENAI_REALTIME_API_VERSION ?? "2025-04-01-preview";

// ============================================================================
// User / Location
// ============================================================================

export const USER_ADDRESS = process.env.USER_ADDRESS;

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
