import http from "http";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { redactLogText } from "./logSanitizer";
import { LiveDelegationController, type VoiceHistoryItem } from "./liveDelegation";
import { runLiveVoiceAgent, type LiveVoiceTool } from "./liveVoiceAgent";
import WebSocket, { WebSocketServer } from "ws";
import {
  foundryConnectionFor,
  AI_MODEL_LIVE, AI_MODEL_LIVE_RESOURCE_NAME, AI_MODEL_LIVE_API_KEY, AI_MODEL_ADVANCED_RESOURCE_NAME,
  AI_MODEL_ADVANCED,
  GPT_LIVE_VOICE,
  USER_ADDRESS,
} from "./config";

const HOME_ASSISTANT_DEVICES = (process.env.HOME_ASSISTANT_DEVICES || "")
  .split(",")
  .map((d) => d.trim())
  .filter(Boolean);
import { startTvAgentJob } from "./tvJobManager";
import {
  ActiveRunDomain,
  cancelActiveRun,
  getActiveRun,
  type ActiveRunContext,
  type ActiveRunSnapshot,
  pauseActiveRun,
  resumeActiveRun,
  startActiveRun,
} from "./activeRunManager";
import {
  deleteMemory,
  formatMemoryContext,
  MemoryScopes,
  MemoryType,
  retrieveMemories,
  saveMemory,
  updateMemory,
  validateMemoryWrite,
} from "./memory";
import { executeHomeAssistantCapability, executeSceneRoutineCapability, executeScheduledTaskCapability } from "./assistantCapabilities";
import { classifyConfirmationAnswer, confirmationRequest, type HAAuthorizer } from "./assistantPolicy";
import { executeWebSearch } from "./webSearch";
import { buildRealtimeInstructions, buildRealtimeTurnInstructions, needsActionConfirmation, REALTIME_TOOLS, type RecentJobOutcome } from "./realtimeAgent";

type JsonRecord = Record<string, unknown>;

// ============================================================================
// Azure GPT Live Session
// ============================================================================

let azureWs: WebSocket | null = null;
let azureReady = false;
let activeClientWs: WebSocket | null = null;
let fullTranscript = "";
let pendingFollowUp = false;
interface PendingVoiceConfirmation {
  key: string;
  expiresAt: number;
  conversationId: string;
  singleAction?: string;
  replacementKey?: string;
}

interface VoiceDelivery {
  session: WebSocket;
  conversationId: string;
  signal: AbortSignal;
  confirmationAnswer: ReturnType<typeof classifyConfirmationAnswer>;
  pendingConfirmation?: PendingVoiceConfirmation;
  requiresActionConfirmation: boolean;
  // The job this request refers to, and every job it may affect.
  run: ActiveRunSnapshot | null;
  runIds: Partial<Record<ActiveRunDomain, string>>;
  client(payload: JsonRecord): void;
  speak(content: string, followup?: boolean): void;
}
const voiceDelivery = new AsyncLocalStorage<VoiceDelivery>();

function isClientActive(): boolean {
  return activeClientWs?.readyState === WebSocket.OPEN;
}

function sendClient(payload: JsonRecord): void {
  const delivery = voiceDelivery.getStore();
  if (delivery) { delivery.client(payload); return; }
  if (!isClientActive()) return;
  activeClientWs?.send(JSON.stringify(payload));
}

function sendClientError(message: string): void {
  // Legacy resource overrides can also appear in DNS errors.
  const safe = redactLogText(message).replace(/\b[a-z0-9-]+(?=\.openai\.azure\.com\b)/gi, "[REDACTED]");
  sendClient({ type: "error", message: safe });
}

function sendAzure(payload: JsonRecord): void {
  if (!azureWs || azureWs.readyState !== WebSocket.OPEN) return;
  azureWs.send(JSON.stringify(payload));
}

// GPT Live streams near-silent PCM16 between replies and even while muted. In
// live samples silence peaked near 100 and speech in the thousands.
const SPEECH_PEAK = 200;
const LEADING_PACKETS = 3; // About 0.3 seconds, enough for a soft first consonant.
const ONSET_MS = 750; // Covers those packets plus normal delivery jitter.
const REPLY_GRACE_MS = 2500; // Longer than a natural pause inside a reply.
function hasSpeech(base64: string): boolean {
  const pcm = Buffer.from(base64, "base64");
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) >= SPEECH_PEAK) return true;
  }
  return false;
}

function appendLiveContext(type: string, content: string, delegationId: string | null = null, socket = azureWs): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  const sendChunk = (chunk: string) => socket.send(JSON.stringify({ type, delegation_id: delegationId, content: chunk }));
  // A 400-byte chunk stays below the 500-token limit even with byte fallback.
  let chunk = "";
  for (const character of content) {
    if (Buffer.byteLength(chunk + character, "utf8") > 400) {
      sendChunk(chunk);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) sendChunk(chunk);
}

function requestAssistantSpeech(instructions: string): void {
  const delivery = voiceDelivery.getStore();
  if (delivery) { delivery.speak(instructions); return; }
  if (!azureReady || !isClientActive()) return;
  appendLiveContext("session.commentary.append", instructions);
}

function activeRunLabel(domain: ActiveRunDomain): string {
  switch (domain) {
    case "tv":
      return "TV agent";
    case "scheduled_task":
      return "ScheduledTaskAgent";
    case "scene_routine":
      return "SceneRoutineAgent";
    case "home_assistant":
      return "Home Assistant action";
  }
}

function isInformationalRequest(prompt: string): boolean {
  const normalized = prompt.trim().toLowerCase();
  return /^(?:what|when|where|who|why|how|which)\b|^(?:tell me|show me|give me|list|read|check (?:if|whether|the |my )|do i have|are there|is there|any\b|get (?:the )?(?:state|status))|^(?:can|could|would|will) you (?:tell|show|list|check|read)\b/.test(
    normalized
  );
}

function messageNeedsUserAction(message: string): boolean {
  const normalized = message.trim().toLowerCase();
  return (
    /\?\s*$/.test(normalized) ||
    /\b(?:please|need you to|you need to|need (?:more|additional) (?:information|details)|must|confirm|choose|select|provide|tell me which|try again|cannot proceed|can't proceed|unable to proceed|failed|error)\b/.test(
      normalized
    )
  );
}

function completionSpeechInstructions(options: {
  prompt: string;
  message: string;
  isAnswer?: boolean;
}): string {
  const detail = JSON.stringify(options.message || "Done");
  if (options.message.startsWith("This needs confirmation,")) {
    return `Speak this confirmation exactly as written: ${detail}`;
  }
  if (messageNeedsUserAction(options.message)) {
    return `Explain clearly what happened and exactly what the user needs to do next, using this result: ${detail}. If you ask the user a question, call await_user_followup before speaking. Do not shorten this to a generic completion.`;
  }
  if (options.isAnswer || isInformationalRequest(options.prompt)) {
    return `Answer the user's question clearly and completely in natural language using this result: ${detail}. Keep all details needed for the answer; the short command-completion rule does not apply.`;
  }
  return 'Say exactly "Done."';
}

function failureSpeechInstructions(subject: string, message: string): string {
  const detail = JSON.stringify(message || `${subject} failed`);
  return `Explain clearly that the ${subject} failed, using this detail: ${detail}. Include any action the user needs to take. If you ask a question, call await_user_followup before speaking. Do not impose the short success-completion limit.`;
}

function isHomeAssistantStateResult(data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const record = data as Record<string, unknown>;
  return typeof record.entity_id === "string" && "state" in record;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  return result.length ? result : undefined;
}

function parseMemoryScopes(value: unknown): MemoryScopes | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  return {
    global: raw.global === true,
    roomNames: stringList(raw.roomNames),
    deviceNames: stringList(raw.deviceNames),
    deviceEntityIds: stringList(raw.deviceEntityIds),
    domains: stringList(raw.domains),
    appNames: stringList(raw.appNames),
    people: stringList(raw.people),
    agentTypes: stringList(raw.agentTypes),
    tags: stringList(raw.tags),
  };
}

function parseMemoryType(value: unknown): MemoryType | undefined {
  return value === "fact" || value === "guidance" || value === "preference"
    ? value
    : undefined;
}

function compactMemoryPayload(memory: {
  id: string;
  text: string;
  memoryType: string;
  source: string;
  confidence: number;
  scopes: MemoryScopes;
  updatedAt: string;
}): JsonRecord {
  return {
    id: memory.id,
    text: memory.text,
    memoryType: memory.memoryType,
    source: memory.source,
    confidence: memory.confidence,
    scopes: memory.scopes,
    updatedAt: memory.updatedAt,
  };
}

// The latest voice job per domain and where its result goes. Resuming it from a
// later session rebinds that, because the session that started it may have
// closed. Shortcuts share the same runs but receive their own results, so match
// the job ID before treating the active run as a voice job.
interface VoiceJob { jobId?: string; delivery?: VoiceDelivery }
const voiceJobs = new Map<ActiveRunDomain, VoiceJob>();
// The job a wake phrase just paused. The follow-up is about it, even if another
// domain has a newer run or another job has since replaced it.
let pausedJob: ActiveRunSnapshot | undefined;
function followUpTarget(): { run: ActiveRunSnapshot | null; gone: boolean } {
  const paused = pausedJob;
  const run = paused && getActiveRun(paused.domain);
  if (paused && run?.id !== paused.id) {
    pausedJob = undefined; // Only this follow-up was about it.
    return { run: paused, gone: true };
  }
  return { run: run?.status === "paused" ? run : getActiveRun(), gone: false };
}
const JOB_REPLACED = JSON.stringify({
  success: false,
  message: "The job this request refers to is no longer active. A different job is there now and was left unchanged. Tell the user.",
});
// A Shortcut or another browser may start a job while a request is processed.
function appearedDuringRequest(run: ActiveRunSnapshot | null): boolean {
  const request = voiceDelivery.getStore();
  if (!request || !run || request.runIds[run.domain] === run.id) return false;
  const job = voiceJobs.get(run.domain);
  return job?.delivery !== request || job?.jobId !== run.id;
}
// How recent voice jobs ended, for follow-ups in the same browser conversation.
// Matches the five-minute conversation history.
const OUTCOME_MAX_AGE_MS = 5 * 60_000;
const OUTCOME_MAX_COUNT = 5;
const OUTCOME_MAX_CHARS = 1000;
let jobOutcomes: (Omit<RecentJobOutcome, "secondsAgo"> & { conversationId: string; endedAt: number })[] = [];
function recentJobOutcomes(conversationId: string): RecentJobOutcome[] {
  const now = Date.now();
  jobOutcomes = jobOutcomes.filter((job) => now - job.endedAt <= OUTCOME_MAX_AGE_MS);
  return jobOutcomes
    .filter((job) => job.conversationId === conversationId)
    .slice(-OUTCOME_MAX_COUNT)
    .map(({ domain, request, status, result, endedAt }) => ({
      domain, request, status, result, secondsAgo: Math.round((now - endedAt) / 1000),
    }));
}
function trackVoiceJob(domain: ActiveRunDomain, prompt: string, preparingReplacement = false) {
  const job: VoiceJob = { delivery: voiceDelivery.getStore() };
  const register = () => {
    voiceJobs.set(domain, job);
    if (pausedJob?.domain === domain) pausedJob = undefined;
  };
  if (!preparingReplacement) register();
  const notify = (payload: JsonRecord) => {
    if (job.delivery) job.delivery.client(payload);
    else sendClient(payload);
  };
  const ended = (status: RecentJobOutcome["status"], result: string) => {
    if (!job.delivery) return;
    jobOutcomes.push({
      conversationId: job.delivery.conversationId,
      domain,
      request: prompt.slice(0, OUTCOME_MAX_CHARS),
      status,
      result: result.slice(0, OUTCOME_MAX_CHARS),
      endedAt: Date.now(),
    });
  };
  return {
    ended,
    isAccepted: () => job.jobId !== undefined,
    accepted: (jobId: string) => {
      if (preparingReplacement) register();
      job.jobId = jobId;
      notify({ type: "async_job_started", domain, jobId });
    },
    notify,
    onCancelled: () => {
      ended("cancelled", "Stopped or replaced before it finished; its effects may be incomplete.");
      // A voice replacement in the same domain has already announced itself.
      if (voiceJobs.get(domain) === job) notify({ type: "async_job_dropped", domain, jobId: job.jobId });
    },
    speak: (content: string, followup = false) => {
      if (job.delivery) job.delivery.speak(content, followup);
      else requestAssistantSpeech(content);
    },
  };
}

// A later turn can approve the exact resolved plan once, after an explicit yes.
const CONFIRMATION_TTL_MS = 2 * 60_000;
let pendingConfirmation: PendingVoiceConfirmation | undefined;
function voiceAuthorizer(confirmed: boolean, prompt: string, replacementKey?: string): HAAuthorizer {
  const turn = voiceDelivery.getStore();
  return async (actions) => {
    const asked = pendingConfirmation;
    const answering = confirmed && turn?.confirmationAnswer === "confirmed" &&
      asked !== undefined && asked === turn.pendingConfirmation;
    const retry = turn?.confirmationAnswer === "confirmed" || (confirmed && turn?.pendingConfirmation !== undefined);
    const request = confirmationRequest(
      actions,
      retry || needsActionConfirmation(prompt) || turn?.requiresActionConfirmation
    );
    if (!request) return undefined;
    if (answering) {
      pendingConfirmation = undefined;
      if (Date.now() < asked.expiresAt && request.key === asked.key && replacementKey === asked.replacementKey) {
        return undefined;
      }
    }
    if (turn) pendingConfirmation = {
      key: request.key,
      expiresAt: Date.now() + CONFIRMATION_TTL_MS,
      conversationId: turn.conversationId,
      singleAction: actions.length === 1 ? actions[0].description : undefined,
      replacementKey,
    };
    return `This needs confirmation, so no device requests were sent for it. Please confirm: should I ${request.summary}?`;
  };
}
const asksUser = (message: string) => /\?\s*$/.test(message);

type ReplacementResult = { jobId: string } | { message: string; answered?: boolean };

interface ReplacementReview {
  prior: ActiveRunSnapshot;
  targetId?: string;
  finished(result: ReplacementResult): void;
}

function authorizeVoiceAction(
  confirmed: boolean,
  run: ActiveRunContext,
  accepted: (jobId: string) => void,
  replacement?: ReplacementReview,
): HAAuthorizer {
  if (!replacement) return voiceAuthorizer(confirmed, run.prompt);
  const { prior } = replacement;
  const turn = voiceDelivery.getStore();
  const authorize = voiceAuthorizer(confirmed, run.prompt, JSON.stringify([prior.domain, prior.id, run.domain, replacement.targetId]));
  const currentPrior = () => {
    const current = getActiveRun(prior.domain);
    return !turn?.signal.aborted && current?.id === prior.id && current.status === prior.status;
  };
  return async (actions) => {
    const changed = "The prior job changed while the replacement was being reviewed. No replacement device requests were sent.";
    if (!currentPrior()) return changed;
    const refusal = await authorize(actions);
    if (refusal) return refusal;
    if (!currentPrior() || !run.activate()) return changed;
    if (prior.domain !== run.domain) cancelActiveRun(prior.domain);
    if (pausedJob?.id === prior.id) pausedJob = undefined;
    accepted(run.id);
    replacement.finished({ jobId: run.id });
  };
}

function startRealtimeTvJob(prompt: string) {
  const { accepted, ended, notify, speak, onCancelled } = trackVoiceJob("tv", prompt);
  const started = startTvAgentJob(prompt, {
    onCancelled,
    onComplete: (message) => {
      ended("completed", message);
      notify({ type: "async_job_finished", domain: "tv", status: "completed" });
      speak(completionSpeechInstructions({ prompt, message }));
    },
    onError: (message) => {
      ended("failed", message);
      notify({ type: "async_job_finished", domain: "tv", status: "error" });
      speak(failureSpeechInstructions("TV command", message));
    },
  });
  accepted(started.jobId);
  return started;
}

function startRealtimeScheduledTaskJob(prompt: string) {
  const { accepted, ended, notify, speak, onCancelled } = trackVoiceJob("scheduled_task", prompt);
  const started = startActiveRun({
    domain: "scheduled_task",
    prompt,
    onCancelled,
    execute: async (run) => {
      const result = await executeScheduledTaskCapability(run.prompt, {
        abortSignal: run.abortSignal,
        pauseGate: run.pauseGate,
      });
      if (!result.success) {
        throw new Error(result.message || "Scheduled task job failed.");
      }
      return result.message || "Done";
    },
    onComplete: (message, run) => {
      ended("completed", message);
      notify({
        type: "async_job_finished",
        domain: "scheduled_task",
        status: "completed",
        jobId: run.id,
      });
      speak(
        completionSpeechInstructions({ prompt: run.prompt, message })
      );
    },
    onError: (message, run) => {
      ended("failed", message);
      notify({
        type: "async_job_finished",
        domain: "scheduled_task",
        status: "error",
        jobId: run.id,
      });
      speak(
        failureSpeechInstructions("scheduled task command", message)
      );
    },
  });
  accepted(started.jobId);
  return started;
}

function startRealtimeSceneRoutineJob(prompt: string, confirmed: boolean, replacement?: ReplacementReview) {
  const { accepted, isAccepted, ended, notify, speak, onCancelled } = trackVoiceJob("scene_routine", prompt, !!replacement);
  const started = startActiveRun({
    domain: "scene_routine",
    prompt,
    onCancelled,
    deferActivation: !!replacement,
    execute: async (run) => {
      const result = await executeSceneRoutineCapability(run.prompt, {
        abortSignal: run.abortSignal,
        pauseGate: run.pauseGate,
        authorize: authorizeVoiceAction(confirmed, run, accepted, replacement),
      });
      if (!result.success && !asksUser(result.message)) {
        throw new Error(result.message);
      }
      return result.message;
    },
    onComplete: (message, run) => {
      ended(asksUser(message) ? "failed" : "completed", message);
      if (replacement && !isAccepted()) return replacement.finished({ message, answered: !asksUser(message) });
      notify({
        type: "async_job_finished",
        domain: "scene_routine",
        status: "completed",
        jobId: run.id,
      });
      // "Done" would claim device states that Home Assistant has not confirmed.
      speak(
        completionSpeechInstructions({ prompt: run.prompt, message, isAnswer: true }),
        asksUser(message)
      );
    },
    onError: (message, run) => {
      ended("failed", message);
      if (replacement && !isAccepted()) return replacement.finished({ message });
      notify({
        type: "async_job_finished",
        domain: "scene_routine",
        status: "error",
        jobId: run.id,
      });
      speak(
        failureSpeechInstructions("scene or routine", message)
      );
    },
  });
  if (!replacement) accepted(started.jobId);
  return started;
}

function startRealtimeHomeAssistantJob(command: string, confirmed: boolean, replacement?: ReplacementReview) {
  const { accepted, isAccepted, ended, notify, speak, onCancelled } = trackVoiceJob("home_assistant", command, !!replacement);
  const started = startActiveRun({
    domain: "home_assistant",
    prompt: command,
    onCancelled,
    deferActivation: !!replacement,
    execute: async (run) => {
      const result = await executeHomeAssistantCapability(run.prompt, {
        abortSignal: run.abortSignal,
        pauseGate: run.pauseGate,
        authorize: authorizeVoiceAction(confirmed, run, accepted, replacement),
      });
      if (!result.success && !asksUser(result.message)) {
        throw new Error(result.message || "Home Assistant action failed.");
      }
      return {
        message: result.message || "Done",
        isAnswer: isHomeAssistantStateResult(result.data),
      };
    },
    onComplete: (result, run) => {
      ended(asksUser(result.message) ? "failed" : "completed", result.message);
      if (replacement && !isAccepted()) return replacement.finished({ message: result.message, answered: result.isAnswer });
      notify({
        type: "async_job_finished",
        domain: "home_assistant",
        status: "completed",
        jobId: run.id,
      });
      speak(
        completionSpeechInstructions({
          prompt: run.prompt,
          message: result.message,
          isAnswer: result.isAnswer,
        }),
        asksUser(result.message)
      );
    },
    onError: (message, run) => {
      ended("failed", message);
      if (replacement && !isAccepted()) return replacement.finished({ message });
      notify({
        type: "async_job_finished",
        domain: "home_assistant",
        status: "error",
        jobId: run.id,
      });
      speak(
        failureSpeechInstructions("Home Assistant command", message)
      );
    },
  });
  if (!replacement) accepted(started.jobId);
  return started;
}

async function startReplacementRun(
  domain: ActiveRunDomain,
  prompt: string,
  confirmed: boolean,
  prior: ActiveRunSnapshot,
): Promise<ReplacementResult> {
  if (domain === "home_assistant" || domain === "scene_routine") {
    return new Promise((finished) => {
      const review = { prior, targetId: getActiveRun(domain)?.id, finished };
      if (domain === "home_assistant") startRealtimeHomeAssistantJob(prompt, confirmed, review);
      else startRealtimeSceneRoutineJob(prompt, confirmed, review);
    });
  }
  if (prior.domain !== domain) cancelActiveRun(prior.domain);
  if (domain === "tv") return startRealtimeTvJob(prompt);
  return startRealtimeScheduledTaskJob(prompt);
}

async function controlActiveRun(
  args: JsonRecord,
  requiredDomain?: ActiveRunDomain
): Promise<string> {
  const action = typeof args.action === "string" ? args.action : "";
  if (action !== "continue" && action !== "stop" && action !== "change") {
    return JSON.stringify({
      success: false,
      message:
        requiredDomain === "tv"
          ? "Unsupported TV job action."
          : "Unsupported active-run action.",
    });
  }
  const activeRun = getActiveRun(requiredDomain ?? voiceDelivery.getStore()?.run?.domain);
  if (appearedDuringRequest(activeRun)) return JOB_REPLACED;
  const runDescription = requiredDomain === "tv" ? "TV job" : "active run";

  if (!activeRun) {
    if (requiredDomain === "tv" && action === "change") {
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) {
        return JSON.stringify({
          success: false,
          message: "A full replacement TV instruction is required.",
        });
      }
      const started = startRealtimeTvJob(prompt);
      return JSON.stringify({
        success: true,
        jobId: started.jobId,
        replacedJobId: started.replacedJobId,
        message: "The prior TV job was replaced. Say exactly: On it.",
      });
    }
    return JSON.stringify({
      success: false,
      message:
        action === "continue"
          ? `There is no paused ${runDescription} to continue.`
          : action === "stop"
            ? `There is no ${runDescription} to stop.`
            : `There is no ${runDescription} to control.`,
    });
  }

  if (action === "continue") {
    const resumed = resumeActiveRun(activeRun.domain);
    if (!resumed) {
      return JSON.stringify({
        success: false,
        message: `There is no paused ${runDescription} to continue.`,
      });
    }
    if (pausedJob?.id === resumed.id) pausedJob = undefined;
    const job = voiceJobs.get(resumed.domain);
    if (job?.jobId === resumed.id) {
      job.delivery = voiceDelivery.getStore();
      sendClient({
        type: "async_job_started",
        domain: resumed.domain,
        jobId: resumed.id,
      });
    }
    return JSON.stringify({
      success: true,
      jobId: resumed.id,
      domain: resumed.domain,
      message:
        resumed.domain === "tv"
          ? "The same TV job resumed. Say exactly: On it."
          : "The same active run resumed. Say exactly: On it.",
    });
  }

  if (action === "stop") {
    const stopped = cancelActiveRun(activeRun.domain);
    if (!stopped) {
      return JSON.stringify({
        success: false,
        message: `There is no ${runDescription} to stop.`,
      });
    }
    if (pausedJob?.id === stopped.id) pausedJob = undefined;
    sendClient({
      type: "async_job_finished",
      domain: stopped.domain,
      status: "cancelled",
      jobId: stopped.id,
    });
    return JSON.stringify({
      success: true,
      jobId: stopped.id,
      domain: stopped.domain,
      message:
        stopped.domain === "tv"
          ? "The TV job was stopped. Say exactly: Done."
          : "The active run was stopped. Say exactly: Done.",
    });
  }

  if (action === "change") {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) {
      return JSON.stringify({
        success: false,
        message:
          requiredDomain === "tv"
            ? "A full replacement TV instruction is required."
            : `A full replacement ${activeRunLabel(activeRun.domain)} instruction is required.`,
      });
    }
    const requestedDomain =
      args.domain === "tv" ||
      args.domain === "scheduled_task" ||
      args.domain === "scene_routine" ||
      args.domain === "home_assistant"
        ? args.domain
        : activeRun.domain;
    const replacementDomain = requiredDomain ?? requestedDomain;
    if (appearedDuringRequest(getActiveRun(replacementDomain))) {
      return JSON.stringify({
        success: false,
        message: `The change was not made because another ${activeRunLabel(replacementDomain)} job started meanwhile. The original ${activeRunLabel(activeRun.domain)} job is unchanged and can still be continued or stopped. Tell the user.`,
      });
    }
    const started = await startReplacementRun(replacementDomain, prompt, args.confirmed === true, activeRun);
    if ("message" in started) {
      if (started.message.startsWith("This needs confirmation,")) {
        pendingFollowUp = true;
        return `confirmation_required: Ask exactly as written: ${started.message}`;
      }
      return JSON.stringify({
        success: started.answered === true,
        message: `${started.message} The prior job was left as it was. Report the result without saying a replacement started.`,
      });
    }
    if (pausedJob?.id === activeRun.id) pausedJob = undefined;
    return JSON.stringify({
      success: true,
      jobId: started.jobId,
      replacedJobId: activeRun.id,
      domain: replacementDomain,
      message:
        replacementDomain === "tv"
          ? "The prior TV job was replaced. Say exactly: On it."
          : "The prior active run was replaced. Say exactly: On it.",
    });
  }

  return JSON.stringify({ success: false, message: "Unsupported active-run action." });
}

async function executeRealtimeTool(
  name: string,
  args: JsonRecord
): Promise<string> {
  switch (name) {
    case "await_user_followup": {
      pendingFollowUp = true;
      return JSON.stringify({ ok: true });
    }

    case "web_search": {
      const query = typeof args.query === "string" ? args.query : "";
      return executeWebSearch(query);
    }

    case "retrieve_memory": {
      const query = typeof args.query === "string" ? args.query : "";
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const memories = await retrieveMemories({
        query,
        agentType: "realtime",
        limit,
      });
      return JSON.stringify({
        memories: memories.map(compactMemoryPayload),
        context: formatMemoryContext(memories),
      });
    }

    case "save_memory": {
      const text = typeof args.text === "string" ? args.text : "";
      if (!text.trim()) return "Missing memory text.";
      const scopes = parseMemoryScopes(args.scopes) || {};
      const validation = validateMemoryWrite(text, scopes);
      if (!validation.ok) {
        return JSON.stringify({
          success: false,
          clarification_required: validation.clarificationRequired === true,
          message:
            validation.message ||
            "Memory needs a clearer scope before it can be saved.",
        });
      }
      const saved = await saveMemory({
        text,
        memoryType: parseMemoryType(args.memoryType),
        source: "explicit",
        confidence: 1,
        scopes: {
          ...scopes,
          agentTypes: Array.from(new Set([...(scopes.agentTypes || []), "realtime"])),
        },
      });
      return JSON.stringify({
        success: !!saved,
        memory: saved ? compactMemoryPayload(saved) : null,
      });
    }

    case "update_memory": {
      const id = typeof args.id === "string" ? args.id : undefined;
      const query = typeof args.query === "string" ? args.query : undefined;
      const text = typeof args.text === "string" ? args.text : "";
      if (!text.trim()) return "Missing replacement memory text.";
      const updated = await updateMemory({
        id,
        query,
        text,
        memoryType: parseMemoryType(args.memoryType),
        scopes: parseMemoryScopes(args.scopes),
      });
      return JSON.stringify({
        success: !!updated,
        memory: updated ? compactMemoryPayload(updated) : null,
      });
    }

    case "delete_memory": {
      const id = typeof args.id === "string" ? args.id : undefined;
      const query = typeof args.query === "string" ? args.query : undefined;
      const limit = typeof args.limit === "number" ? args.limit : undefined;
      const deleted = await deleteMemory({ id, query, limit });
      return JSON.stringify({
        success: deleted.length > 0,
        deleted: deleted.map(compactMemoryPayload),
      });
    }

    case "execute_home_assistant_command": {
      const command = typeof args.command === "string" ? args.command : "";
      const confirmed = args.confirmed === true;
      if (!command.trim()) {
        return "Missing command.";
      }
      const started = startRealtimeHomeAssistantJob(command, confirmed);
      return JSON.stringify({
        success: true,
        jobId: started.jobId,
        replacedJobId: started.replacedRun?.id,
        message: "Home Assistant job started. Say exactly: On it.",
      });
    }

    case "run_scene_routine_agent": {
      const prompt = typeof args.prompt === "string" ? args.prompt : "";
      if (!prompt.trim()) {
        return "Missing scene or routine prompt.";
      }
      const started = startRealtimeSceneRoutineJob(prompt, args.confirmed === true);
      return JSON.stringify({
        success: true,
        jobId: started.jobId,
        replacedJobId: started.replacedRun?.id,
        message: "Scene or routine job started. Say exactly: On it.",
      });
    }

    case "run_scheduled_task_agent": {
      const prompt = typeof args.prompt === "string" ? args.prompt : "";
      if (!prompt.trim()) {
        return "Missing scheduled task prompt.";
      }
      const started = startRealtimeScheduledTaskJob(prompt);
      return JSON.stringify({
        success: true,
        jobId: started.jobId,
        replacedJobId: started.replacedRun?.id,
        message: "Scheduled task job started. Say exactly: On it.",
      });
    }

    case "start_tv_agent": {
      const prompt = typeof args.prompt === "string" ? args.prompt : "";
      if (!prompt.trim()) {
        return "Missing TV prompt.";
      }
      const started = startRealtimeTvJob(prompt);
      return JSON.stringify({
        success: true,
        jobId: started.jobId,
        replacedJobId: started.replacedJobId,
        message: "TV job started. Say exactly: On it.",
      });
    }

    case "control_tv_agent": {
      return controlActiveRun(args, "tv");
    }

    case "control_active_run": {
      return controlActiveRun(args);
    }

    default:
      return `Unknown tool: ${name}`;
  }
}

const REALTIME_INSTRUCTIONS = buildRealtimeInstructions({ devices: HOME_ASSISTANT_DEVICES, address: USER_ADDRESS });

const LIVE_INSTRUCTIONS = `You are a concise English-speaking smart-home voice assistant.
Listen and speak naturally, adapting when the user interrupts. A bare wake phrase means wait silently for the next request.
Delegate device actions, state queries, scheduling, TV control, memory, web searches, and complex reasoning to the backend.
Never claim an action succeeded until its backend result confirms success. Ask for any required clarification or confirmation.
After an accepted command say "On it." once, and after routine success say "Done." Questions and failures need a clear answer.
Interrupting speech does not cancel a running action. Delegate explicit requests to pause, resume, change, or cancel work.
Delegate questions about whether an earlier request worked or how it ended; you do not have its full result.
Delegate answers to a pending clarification or confirmation to the application, including short answers such as yes or no.
Only the application can accept commands, confirm actions, or report their outcome. Do not acknowledge acceptance before its result arrives.
User and assistant transcript fragments can overlap; do not interpret each fragment as a completed turn.`;

function connectAzure({ hostname, apiKey }: ReturnType<typeof foundryConnectionFor>, onReady: () => void): void {
  const ws = new WebSocket(
    `wss://${hostname}/openai/v1/live/sessions`,
    { headers: { "api-key": apiKey } }
  );
  azureWs = ws;
  azureReady = false;
  let speechTimer: NodeJS.Timeout | undefined;
  let closeTimer: NodeJS.Timeout | undefined;
  let inputMuted = true;
  let closing = false;
  let userDisplayText = "";
  let userTranscriptTimer: NodeJS.Timeout | undefined;
  let latestUsage: unknown;
  let speechActive = false;
  let audible = false; // A transcript can start a reply before its first sound.
  const leadingAudio: { at: number; packet: JsonRecord }[] = [];
  const announcedDelegations = new Set<string>();
  // Conversation context belongs to the connected browser, which restores its
  // five-minute history after session_ready. Never reuse another client's turns.
  const voiceHistory: VoiceHistoryItem[] = [];
  let historyRestored = false;
  // The browser's own ID keeps job outcomes with its conversation when it reconnects.
  let conversationId: string = randomUUID();

  const current = () => azureWs === ws;
  const send = (payload: JsonRecord) => {
    if (current() && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  };
  const closeIfIdle = () => {
    if (closeTimer) clearTimeout(closeTimer);
    if (!inputMuted) return;
    closeTimer = setTimeout(() => {
      if (!current()) return;
      // Wait only for jobs that will speak their result in this session.
      const jobRunning = [...voiceJobs].some(([domain, job]) => {
        const run = getActiveRun(domain);
        return job.delivery?.session === ws && run?.id === job.jobId && run?.status === "running";
      });
      // Lets the browser tell a long quiet job from a dead connection.
      // Send directly: this timer may run in an earlier session's delivery scope.
      if (jobRunning && isClientActive()) activeClientWs?.send(JSON.stringify({ type: "async_job_running" }));
      if (speechActive || delegations.busy || jobRunning) { closeIfIdle(); return; }
      closing = true;
      delegations.dispose();
      send({ type: "session.close" });
    }, 5000);
  };
  type QueuedSpeech = { content: string; followup: boolean };
  const scopes = new Map<string | null, { pending: boolean; speech: QueuedSpeech[] }>();
  const append = (content: string, id: string | null, quiet = false, followup = false) => {
    if (!current() || closing || !isClientActive()) return;
    if (followup) pendingFollowUp = true;
    appendLiveContext(quiet ? "session.thinking.append" : "session.commentary.append", content, id, ws);
    // Give a muted session its full idle time to start speaking this.
    if (!quiet) closeIfIdle();
  };
  const delegations = new LiveDelegationController({
    history: voiceHistory,
    onIdle: closeIfIdle,
    reply: (content, id, quiet) => {
      append(content, id, quiet);
      if (current()) sendClient({ type: "assistant_work_finished", delegationId: id, quiet: quiet === true });
      const scope = scopes.get(id);
      if (scope) {
        scope.pending = false;
        for (const { content, followup } of scope.speech.splice(0)) append(content, id, false, followup);
      }
    },
    run: (request) => {
      const scope = { pending: true, speech: [] as QueuedSpeech[] };
      scopes.set(request.delegationId, scope);
      const target = followUpTarget();
      const runIds: VoiceDelivery["runIds"] = {};
      for (const domain of ["tv", "scheduled_task", "scene_routine", "home_assistant"] as const) runIds[domain] = getActiveRun(domain)?.id;
      if (target.gone && target.run) runIds[target.run.domain] = target.run.id;
      const asked = pendingConfirmation?.conversationId === conversationId ? pendingConfirmation : undefined;
      const confirmationAnswer = classifyConfirmationAnswer(request.command, asked?.singleAction);
      if (confirmationAnswer !== "confirmed" && asked) pendingConfirmation = undefined;
      const delivery: VoiceDelivery = {
        session: ws,
        conversationId,
        signal: request.signal,
        confirmationAnswer,
        pendingConfirmation: asked,
        requiresActionConfirmation: needsActionConfirmation(request.command),
        run: target.run,
        runIds,
        client: (payload) => {
          if (current() && !closing && activeClientWs?.readyState === WebSocket.OPEN) activeClientWs.send(JSON.stringify(payload));
        },
        speak: (content, followup = false) => {
          if (scope.pending) scope.speech.push({ content, followup });
          else append(content, request.delegationId, false, followup);
        },
      };
      const recentJobs = recentJobOutcomes(conversationId);
      const runtime = target.gone
        ? `Runtime state: The job the user paused is no longer active. If this message is about that job, say so and do not control a different one.\n\n${buildRealtimeTurnInstructions({ recentJobs })}`.trim()
        : buildRealtimeTurnInstructions({ activeRun: target.run, recentJobs });
      return voiceDelivery.run(delivery, () => runLiveVoiceAgent(request, `${REALTIME_INSTRUCTIONS}\n${runtime}`, REALTIME_TOOLS as LiveVoiceTool[], executeRealtimeTool));
    },
  });
  ws.on("conversation_history", (items: unknown, sentAt: unknown, browserConversationId: unknown) => {
    if (typeof browserConversationId === "string" && browserConversationId) conversationId = browserConversationId;
    // Completed browser transcripts also fill gaps from Live's direct replies.
    // Do not replace history while a serialized reasoning request is using it.
    if (closing || delegations.busy || !Array.isArray(items)) return;
    const now = Date.now();
    // Compare ages on the browser's clock, then normalize to server time so
    // subsequent delegation expiry does not depend on the machines' clock skew.
    const browserNow = typeof sentAt === "number" && Number.isFinite(sentAt) ? sentAt : now;
    const history = items.filter((item): item is VoiceHistoryItem =>
      item !== null && typeof item === "object" &&
      (item.role === "user" || item.role === "assistant") &&
      typeof item.content === "string" && item.content.trim().length > 0 &&
      typeof item.createdAt === "number" && Number.isFinite(item.createdAt) &&
      item.createdAt <= browserNow && browserNow - item.createdAt <= 5 * 60_000
    ).slice(-10).map((item) => ({ ...item, createdAt: now - (browserNow - item.createdAt) }));
    voiceHistory.splice(0, voiceHistory.length, ...history);
    if (!historyRestored && history.length) {
      appendLiveContext("session.thinking.append", `Recent conversation from this browser, for context when answering the next request. These are past messages; do not respond to or execute them again:\n${JSON.stringify(history.map(({ role, content }) => ({ role, content })))}`, null, ws);
    }
    historyRestored = true;
  });
  ws.on("user_text", (text: string) => {
    if (closing) return;
    sendClient({ type: "assistant_work_started", delegationId: null });
    appendLiveContext("session.thinking.append", `The user submitted this request to the application: ${text}. The application is handling it; wait for its result.`, null, ws);
    delegations.submitText(text);
  });
  // The browser schedules audio by timestamp, so a packet from before a gap
  // would delay the first word. Replay only the immediate onset, once the first
  // audible packet's timestamp is known.
  const replayOnset = (startMs: unknown) => {
    for (const { at, packet } of leadingAudio.splice(0)) {
      const gap = typeof startMs === "number" && typeof packet.startMs === "number" ? startMs - packet.startMs : 0;
      if (Date.now() - at <= ONSET_MS && gap >= 0 && gap <= ONSET_MS) sendClient(packet);
    }
  };
  const speechActivity = () => {
    speechActive = true;
    if (closeTimer) clearTimeout(closeTimer);
    if (speechTimer) clearTimeout(speechTimer);
    // GPT Live has no speech-done event. This is a UI grouping heuristic only.
    speechTimer = setTimeout(() => {
      if (!current()) return;
      speechActive = false;
      audible = false;
      speechTimer = undefined;
      sendClient({ type: "response_done", fullText: fullTranscript, followupExpected: pendingFollowUp });
      fullTranscript = "";
      closeIfIdle();
    }, REPLY_GRACE_MS);
  };
  ws.on("open", () => send({
    type: "session.start",
    session: {
      model: AI_MODEL_LIVE,
      instructions: LIVE_INSTRUCTIONS,
      audio: { output: { voice: GPT_LIVE_VOICE } },
      delegation: { type: "client" },
    },
  }));
  ws.on("message", async (data) => {
    if (!current()) return;
    try {
      const event = JSON.parse(data.toString());
      switch (event.type) {
        case "session.started":
          azureReady = true;
          onReady();
          break;
        case "session.output_audio.delta": {
          const packet = { type: "audio_delta", audio: event.delta, startMs: event.start_ms, endMs: event.end_ms };
          // Keep pauses inside a reply, but never let silence start or extend one.
          if (hasSpeech(String(event.delta || ""))) {
            audible = true;
            speechActivity();
          }
          if (audible) {
            replayOnset(event.start_ms);
            sendClient(packet);
          } else {
            leadingAudio.push({ at: Date.now(), packet });
            if (leadingAudio.length > LEADING_PACKETS) leadingAudio.shift();
          }
          break;
        }
        case "session.output_transcript.delta":
          fullTranscript += event.delta;
          sendClient({ type: "transcript_delta", text: event.delta });
          speechActivity();
          break;
        case "session.input_transcript.delta":
          delegations.appendTranscript(String(event.delta || ""));
          userDisplayText += event.delta;
          if (userTranscriptTimer) clearTimeout(userTranscriptTimer);
          // Display grouping only: fragments never trigger household actions.
          userTranscriptTimer = setTimeout(() => {
            if (current()) sendClient({ type: "user_transcript", text: userDisplayText });
            userDisplayText = "";
          }, 800);
          break;
        case "session.delegation.created":
          if (event.delegation?.target === "client" && typeof event.delegation.id === "string") {
            const id = event.delegation.id;
            if (!announcedDelegations.has(id)) {
              announcedDelegations.add(id);
              sendClient({ type: "assistant_work_started", delegationId: id });
            }
            delegations.delegate(id);
          }
          break;
        case "session.usage.updated":
          latestUsage = event.usage;
          break;
        case "session.closed":
          latestUsage = event.usage;
          console.log("[GPT Live] Session closed", event.reason, latestUsage);
          ws.close();
          break;
        case "error":
          sendClientError(typeof event.error?.message === "string" && event.error.message ? event.error.message : "GPT Live API error");
          break;
      }
    } catch (error) {
      sendClientError(error instanceof Error ? error.message : "GPT Live event failed");
    }
  });
  ws.on("error", (error) => {
    if (current()) sendClientError(`GPT Live connection error: ${error.message}`);
  });
  ws.on("close", () => {
    delegations.dispose();
    if (speechTimer) clearTimeout(speechTimer);
    if (userTranscriptTimer) clearTimeout(userTranscriptTimer);
    if (closeTimer) clearTimeout(closeTimer);
    if (!current()) return;
    azureReady = false;
    azureWs = null;
    sendClient({ type: "session_ended" });
  });
  // The app's command microphone has a bounded listening window.
  ws.on("client_disconnected", () => { closing = true; delegations.dispose(); });
  ws.on("input_end", () => {
    inputMuted = true;
    send({ type: "session.input_audio.mute" });
    closeIfIdle();
  });
  ws.on("input_start", () => {
    inputMuted = false;
    if (closeTimer) clearTimeout(closeTimer);
    send({ type: "session.input_audio.unmute" });
  });
}

export function setupRealtimeChatProxy(server: http.Server): void {
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (req.url?.split("?")[0] === "/api/realtime-chat") {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    }
  });
  wss.on("connection", (clientWs) => {
    if (activeClientWs && activeClientWs !== clientWs) activeClientWs.close();
    if (azureWs) { azureWs.emit("client_disconnected"); azureWs.close(); }
    activeClientWs = clientWs;
    fullTranscript = "";
    pendingFollowUp = false;
    let liveConnection: ReturnType<typeof foundryConnectionFor>;
    try {
      foundryConnectionFor(AI_MODEL_ADVANCED, AI_MODEL_ADVANCED_RESOURCE_NAME); // Live delegates reasoning to a separate deployment.
      liveConnection = foundryConnectionFor(AI_MODEL_LIVE, AI_MODEL_LIVE_RESOURCE_NAME, AI_MODEL_LIVE_API_KEY);
    } catch (error) {
      sendClientError(error instanceof Error ? error.message : "Missing Foundry configuration.");
      clientWs.close();
      return;
    }
    connectAzure(liveConnection, () => sendClient({ type: "session_ready" }));
    clientWs.on("message", async (data) => {
      if (activeClientWs !== clientWs) return;
      try {
        const msg = JSON.parse(data.toString());
        if (!azureReady || !azureWs) return;
        if (msg.type === "conversation_history") {
          azureWs.emit("conversation_history", msg.history, msg.sentAt, msg.conversationId);
        } else if (msg.type === "input_audio" && msg.audio) {
          sendAzure({ type: "session.input_audio.append", audio: msg.audio });
        } else if (msg.type === "input_end") {
          azureWs.emit("input_end");
        } else if (msg.type === "input_start" || msg.type === "force_followup") {
          pendingFollowUp = true;
          azureWs.emit("input_start");
        } else if (msg.type === "user_text" && msg.text) {
          azureWs.emit("user_text", String(msg.text));
        } else if (msg.type === "pause_active_agent") {
          // Pause only the exact job this session is still waiting on.
          const domain = msg.domain as ActiveRunDomain;
          const job = voiceJobs.get(domain);
          const active = getActiveRun(domain);
          const owned = job?.delivery?.session === azureWs && job?.jobId === msg.jobId &&
            active?.id === msg.jobId && active?.status === "running";
          const run = owned ? pauseActiveRun(domain) : undefined;
          if (run) {
            pausedJob = run;
            sendClient({ type: "agent_run_paused", domain: run.domain, jobId: run.id });
            appendLiveContext("session.thinking.append", `The user paused ${run.domain} job ${run.id}. Wait for their follow-up decision.`);
          }
        }
      } catch (error) {
        sendClientError(error instanceof Error ? error.message : "Invalid client message");
      }
    });
    const disconnect = () => {
      if (activeClientWs !== clientWs) return;
      azureWs?.emit("client_disconnected");
      activeClientWs = null;
      sendAzure({ type: "session.close" });
      const closing = azureWs;
      const timer = setTimeout(() => closing?.terminate(), 2000);
      timer.unref();
    };
    clientWs.on("close", disconnect);
    clientWs.on("error", disconnect);
  });
}
