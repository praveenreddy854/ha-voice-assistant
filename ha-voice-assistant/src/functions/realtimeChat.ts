// GPT Live backend proxy client with continuous 24 kHz PCM16 audio playback.
import { AnnouncementQueue } from "./announcements";
import { BASE_URL } from "./httpUtils";
import { messageHistoryManager } from "../utils/sessionManager";

let activeWs: WebSocket | null = null;
let activeAudioCtx: AudioContext | null = null;
let nextPlayTime = 0;
let audioTimelineOrigin: number | null = null;
const playbackSources = new Set<AudioBufferSourceNode>();
const playbackWaits = new Set<() => void>();
let playbackVersion = 0;
let activeMicStream: MediaStream | null = null;
let activeMicCtx: AudioContext | null = null;
let activeProcessor: ScriptProcessorNode | null = null;
let activeMicOutput: GainNode | null = null;
let activeMicStart: Promise<void> | null = null;
let micLifecycleVersion = 0;
let micSetupTimer: ReturnType<typeof setTimeout> | undefined;
let micHealthTimer: ReturnType<typeof setInterval> | undefined;
let micRetries = 0;
// Whether the backend currently expects microphone input for this session.
let backendInputOpen = false;
let micDeadline = 0;
let cancelMicRetry: (() => void) | undefined;
let onMicReady: (() => void) | undefined;
let replyTimer: ReturnType<typeof setTimeout> | undefined;
let onsetTimer: ReturnType<typeof setTimeout> | undefined;
let micObservers: Array<() => void> = [];

let activeSessionReady = false;
let activeConnectTimer: ReturnType<typeof setTimeout> | null = null;
let turnLifecycleVersion = 0;
// Invalidates a finished response still draining when its turn is interrupted.
// A turn that inherits an async reply keeps this version so the reply completes.
let completionVersion = 0;
let pendingConnectResolvers: Array<(ws: WebSocket) => void> = [];
let pendingConnectRejectors: Array<(error: Error) => void> = [];

// Per-request callbacks (replaced on each startRealtimeChat call)
let currentOnTranscriptDelta: ((delta: string) => void) | undefined;
let currentOnDone: ((fullText: string) => void) | undefined;
let currentOnError: ((error: string) => void) | undefined;
let currentOnUserTranscript: ((text: string) => void) | undefined;
let currentOnAsyncJobStarted: (() => void) | undefined;
let currentOnListeningWindowChange:
  | ((remainingSeconds: number | null) => void)
  | undefined;

// Global handlers for events that arrive outside an active voice turn
// (e.g. async active-run completion or follow-up question while the wake-word
// listener is active).
export type AsyncJobKind = "completed" | "cancelled" | "needs_input" | "error";
let globalOnAsyncJobEvent: ((event: { kind: AsyncJobKind; domain?: string }) => void) | undefined;
let globalOnAsyncAssistantSpeechEnd:
  | ((info: { followupExpected: boolean }) => void)
  | undefined;
let assistantSpeakingOutsideTurn = false;
let assistantSpeakingOutsideTurnFollowup = false;
let globalOnAgentRunPaused:
  | ((info: { domain?: string; jobId?: string }) => void)
  | undefined;

export function setAsyncJobEventHandler(
  handler: ((event: { kind: AsyncJobKind; domain?: string }) => void) | undefined
): void {
  globalOnAsyncJobEvent = handler;
}

export function setAsyncAssistantSpeechEndHandler(
  handler: ((info: { followupExpected: boolean }) => void) | undefined
): void {
  globalOnAsyncAssistantSpeechEnd = handler;
}

export function setAgentRunPausedHandler(
  handler:
    | ((info: { domain?: string; jobId?: string }) => void)
    | undefined
): void {
  globalOnAgentRunPaused = handler;
}

let globalOnCommandCancelled:
  | ((info: { tvJobId: string | null }) => void)
  | undefined;

export function setCommandCancelledHandler(
  handler: ((info: { tvJobId: string | null }) => void) | undefined
): void {
  globalOnCommandCancelled = handler;
}

function stopAndResetAudioPlayback(): void {
  playbackVersion++;
  for (const source of playbackSources) {
    source.onended = null;
    source.stop();
    source.disconnect();
  }
  playbackSources.clear();
  for (const finish of playbackWaits) finish();
  nextPlayTime = 0;
  audioTimelineOrigin = null;
  audioChunksInResponse = 0;
  loggedAudioDeltaForResponse = false;
}
let currentResolve: (() => void) | null = null;
let currentMode: "text" | "voice" | null = null;
let voiceTurnResolved = false;
let listeningWindowExpired = false;
let assistantResponsePending = false;
let responseActivityVersion = 0;
const pendingAssistantWork = new Set<string>();
// Jobs still running for this connection, by domain, newest last.
const activeAgentJobs = new Map<string, string | undefined>();
let jobSignalAt = -Infinity;
let jobSignalTimer: ReturnType<typeof setTimeout> | undefined;
let audioChunksInResponse = 0;
let loggedAudioDeltaForResponse = false;
let listeningWindowTimer: ReturnType<typeof setTimeout> | null = null;
let listeningWindowInterval: ReturnType<typeof setInterval> | null = null;

const SAMPLE_RATE = 24000;
const LISTENING_WINDOW_MS = 30000;
const REPLY_ONSET_MS = 1000;
const RESULT_GRACE_MS = 2000;
const JOB_SIGNAL_MS = 15_000; // The backend signals about every five seconds.

interface RealtimeVoiceTurnOptions {
  /** Once the warmup has finished and the first frame has been sent. */
  onMicReady?: () => void;
  onListeningWindowChange?: (remainingSeconds: number | null) => void;
  /** A command captured together with the browser wake phrase. */
  initialText?: string;
}

function resolvePendingConnections(ws: WebSocket): void {
  for (const resolve of pendingConnectResolvers.splice(0)) {
    resolve(ws);
  }
  pendingConnectRejectors = [];
}

function rejectPendingConnections(error: Error): void {
  for (const reject of pendingConnectRejectors.splice(0)) {
    reject(error);
  }
  pendingConnectResolvers = [];
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function clearListeningWindow(): void {
  if (listeningWindowTimer) {
    clearTimeout(listeningWindowTimer);
    listeningWindowTimer = null;
  }
  if (listeningWindowInterval) {
    clearInterval(listeningWindowInterval);
    listeningWindowInterval = null;
  }
  currentOnListeningWindowChange?.(null);
}

function resolveCurrentTurn(): void {
  const wasVoice = currentMode === "voice";
  if (wasVoice && voiceTurnResolved) return;

  if (wasVoice) {
    voiceTurnResolved = true;
  }
  turnLifecycleVersion++;
  completionVersion++;
  clearTimeout(replyTimer);
  clearTimeout(onsetTimer);
  onsetTimer = undefined;
  // A new turn inherits a result already announced outside one.
  if (!assistantSpeakingOutsideTurn) clearResult();
  onMicReady = undefined;
  clearListeningWindow();
  stopMicStreaming();
  currentMode = null;
  if (!assistantSpeakingOutsideTurn) announcements.setBusy(false);
  if (wasVoice && activeAgentJobs.size > 0) watchJobSignals();
  currentResolve?.();
  currentResolve = null;
}

// A job can outlast its voice turn. If the backend goes silent, drop the dead
// connection so the next turn opens a new one.
function watchJobSignals(): void {
  clearTimeout(jobSignalTimer);
  jobSignalTimer = setTimeout(() => {
    resetRealtimeSocket();
    releaseOutsideTurnSpeech();
  }, JOB_SIGNAL_MS);
}

function stopWatchingJobSignals(): void {
  clearTimeout(jobSignalTimer);
  jobSignalTimer = undefined;
}

function failCurrentTurn(message: string): void {
  stopAndResetAudioPlayback();
  currentOnError?.(message);
  resolveCurrentTurn();
  releaseOutsideTurnSpeech();
}

// The session ended before an async reply could report completion.
function releaseOutsideTurnSpeech(): void {
  if (!assistantSpeakingOutsideTurn) return;
  assistantSpeakingOutsideTurn = false;
  assistantSpeakingOutsideTurnFollowup = false;
  announcements.setBusy(false);
  globalOnAsyncAssistantSpeechEnd?.({ followupExpected: false });
}

// Finished work is announced before its result is spoken, and replies do not say
// which result they contain. Until one ends without another starting shortly
// after, assume a result is still to come.
let replyOpen = false;
let resultDue = false;
let resultTimer: ReturnType<typeof setTimeout> | undefined;

function expectResult(): void {
  clearTimeout(resultTimer);
  resultDue = true;
}

function clearResult(): void {
  clearTimeout(resultTimer);
  resultDue = false;
}

function noteReplyActivity(): void {
  replyOpen = true;
  clearTimeout(resultTimer);
  assistantResponsePending = true;
  responseActivityVersion++;
}

function closeReply(): void {
  if (!replyOpen) return;
  replyOpen = false;
  if (!resultDue) return;
  clearTimeout(resultTimer);
  resultTimer = setTimeout(() => {
    clearResult();
    resolveExpiredTurnWhenFinished();
  }, RESULT_GRACE_MS);
}

function resolveExpiredTurnWhenFinished(): void {
  if (currentMode === "voice" && listeningWindowExpired && onsetTimer === undefined && !assistantResponsePending && !resultDue &&
      pendingAssistantWork.size === 0 && activeAgentJobs.size === 0) resolveCurrentTurn();
}

// A half-open connection or missing final event must not permanently disable
// wake detection. Allow queued audio to drain and refresh on actual progress.
function watchExpiredTurn(): void {
  clearTimeout(replyTimer);
  if (currentMode !== "voice" || !listeningWindowExpired) return;
  const tailMs = Math.max(0, nextPlayTime - (activeAudioCtx?.currentTime ?? 0)) * 1000;
  replyTimer = setTimeout(() => {
    // A long quiet job can still report on this connection. Release wake
    // detection now; its result reopens a turn when it arrives.
    if (activeAgentJobs.size > 0 && Date.now() - jobSignalAt < JOB_SIGNAL_MS) {
      resolveCurrentTurn();
      return;
    }
    resetRealtimeSocket();
    failCurrentTurn("Voice response timed out. Please try again.");
  }, tailMs + 90_000);
}

function startListeningWindow(durationMs: number): void {
  clearListeningWindow();

  micDeadline = Date.now() + durationMs;
  let remainingSeconds = Math.ceil(durationMs / 1000);
  currentOnListeningWindowChange?.(remainingSeconds);

  listeningWindowInterval = setInterval(() => {
    remainingSeconds = Math.max(0, Math.ceil((micDeadline - Date.now()) / 1000));
    currentOnListeningWindowChange?.(remainingSeconds);
  }, 1000);

  listeningWindowTimer = setTimeout(() => {
    console.log("[RealtimeChat] Follow-up window expired");
    listeningWindowExpired = true;
    clearListeningWindow();
    stopMicStreaming();
    watchExpiredTurn();
    // The microphone cap does not end reasoning, streaming, or playback. A reply
    // may also have just begun too quietly for the proxy to forward it yet.
    onsetTimer = setTimeout(() => {
      onsetTimer = undefined;
      resolveExpiredTurnWhenFinished();
    }, REPLY_ONSET_MS);
  }, durationMs);
}

function pcm16Base64ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const len = binary.length;
  const samples = new Float32Array(len / 2);
  for (let i = 0; i < samples.length; i++) {
    const lo = binary.charCodeAt(i * 2);
    const hi = binary.charCodeAt(i * 2 + 1);
    // Little-endian signed 16-bit
    let val = lo | (hi << 8);
    if (val >= 0x8000) val -= 0x10000;
    samples[i] = val / 32768;
  }
  return samples;
}

function playPcm16Chunk(samples: Float32Array, startMs?: number, endMs?: number): void {
  const output = getOutput();

  // Keep the mic open during playback so the user can barge in with the wake
  // phrase. Browser echo cancellation suppresses the assistant's own audio.

  audioChunksInResponse += 1;
  if (!loggedAudioDeltaForResponse) {
    console.log("[RealtimeChat] Realtime audio playback started");
    loggedAudioDeltaForResponse = true;
  }
  if (output.state !== "running") prepareRealtimeAudioOutput();

  const buffer = output.createBuffer(1, samples.length, SAMPLE_RATE);
  buffer.getChannelData(0).set(samples);

  const source = output.createBufferSource();
  source.buffer = buffer;
  source.connect(output.destination);
  playbackSources.add(source);
  source.onended = () => {
    playbackSources.delete(source);
    source.disconnect();
  };

  const now = output.currentTime;
  if (nextPlayTime < now) {
    nextPlayTime = now + 0.05; // small lead to avoid underrun
  }
  if (typeof startMs === "number") {
    if (audioTimelineOrigin === null) audioTimelineOrigin = nextPlayTime - startMs / 1000;
    nextPlayTime = Math.max(nextPlayTime, audioTimelineOrigin + startMs / 1000);
  }
  source.start(nextPlayTime);
  nextPlayTime += buffer.duration;
}

async function waitForQueuedAudio(): Promise<void> {
  if (!activeAudioCtx || audioChunksInResponse === 0) return;

  if (activeAudioCtx.state !== "running") prepareRealtimeAudioOutput();
  const queued = [...playbackSources];

  const remainingMs = Math.max(
    0,
    Math.ceil((nextPlayTime - activeAudioCtx.currentTime) * 1000)
  );
  if (remainingMs > 0) {
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        playbackWaits.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, remainingMs + 100);
      playbackWaits.add(finish);
    });
  }
  // The audio clock pauses during device interruptions. A wall-clock timer
  // alone could let stale speech play over the next announcement on resume.
  for (const source of queued) {
    if (!playbackSources.delete(source)) continue;
    source.onended = null;
    source.disconnect();
  }
  if (!playbackSources.size) {
    nextPlayTime = 0;
    audioTimelineOrigin = null;
  }
}

// Replies complete in the order they finished, even if a later one has no audio.
let lastCompletion: Promise<void> = Promise.resolve();
function finishResponse(fullText: string, followupExpected: boolean): void {
  lastCompletion = completeResponse(fullText, followupExpected, lastCompletion).catch((error) => {
    console.error("[RealtimeChat] Failed to complete response:", error);
  });
}

async function completeResponse(fullText: string, followupExpected: boolean, previous: Promise<void>): Promise<void> {
  const responseVersion = completionVersion;
  const responsePlaybackVersion = playbackVersion;
  const activityVersion = responseActivityVersion;

  // response_done means generation ended, not playback. Keep capturing speech
  // while queued audio drains, and discard this completion if interrupted.
  await waitForQueuedAudio();
  await previous;
  if (responseVersion !== completionVersion || responsePlaybackVersion !== playbackVersion) return;
  // A newer reply owns the playback and turn state, but this one still finished.
  const superseded = activityVersion !== responseActivityVersion;
  if (superseded && !fullText.trim()) return;
  if (audioChunksInResponse === 0 && fullText.trim()) {
    console.warn("[RealtimeChat] Response completed without audio deltas");
  }

  if (fullText.trim()) {
    messageHistoryManager.addMessage("assistant", fullText);
    syncConversationHistory();
  }
  currentOnDone?.(fullText);
  if (superseded) return;
  audioChunksInResponse = 0;
  loggedAudioDeltaForResponse = false;
  assistantResponsePending = false;

  if (currentMode !== "voice" || voiceTurnResolved) {
    announcements.setBusy(false);
    if (currentMode === "text") {
      currentMode = null;
      currentResolve?.();
      currentResolve = null;
    }
    if (assistantSpeakingOutsideTurn) {
      const info = {
        followupExpected: followupExpected || assistantSpeakingOutsideTurnFollowup,
      };
      assistantSpeakingOutsideTurn = false;
      assistantSpeakingOutsideTurnFollowup = false;
      globalOnAsyncAssistantSpeechEnd?.(info);
    }
    return;
  }

  // Keep the mic available, but DO NOT restart the
  // listening window — it was started once when the turn was activated and
  // is a hard 30s cap. Otherwise stray TV/ambient responses would keep
  // resetting the timer and the session would never close.
  void followupExpected;

  if (listeningWindowExpired) {
    resolveExpiredTurnWhenFinished();
    return;
  }

  // Reacquiring the mic can take seconds; do not hold up the next completion.
  void ensureMicStreamingForFollowUp();
}

function floatToPcm16Base64(input: Float32Array, inputSampleRate: number): string {
  const ratio = inputSampleRate / SAMPLE_RATE;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const pcm = new Int16Array(outputLength);

  for (let i = 0; i < outputLength; i++) {
    const sourceIndex = Math.min(input.length - 1, Math.round(i * ratio));
    const sample = Math.max(-1, Math.min(1, input[sourceIndex]));
    pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }

  let binary = "";
  const bytes = new Uint8Array(pcm.buffer);
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function handleMessage(event: MessageEvent): void {
  try {
    const msg = JSON.parse(event.data);

    switch (msg.type) {
      case "session_ready":
        if (activeConnectTimer) clearTimeout(activeConnectTimer);
        activeConnectTimer = null;
        activeSessionReady = true;
        if (activeWs) {
          syncConversationHistory();
          resolvePendingConnections(activeWs);
        }
        break;

      case "audio_delta":
        if (msg.audio) {
          noteReplyActivity();
          const samples = pcm16Base64ToFloat32(msg.audio);
          if (!audioChunksInResponse) announcements.setBusy(true);
          playPcm16Chunk(samples, msg.startMs, msg.endMs);
        }
        break;

      case "transcript_delta":
        noteReplyActivity();
        // Mic stays open while the assistant speaks so the user can interrupt;
        // browser echoCancellation suppresses the assistant's own audio.
        currentOnTranscriptDelta?.(msg.text);
        break;

      case "assistant_interrupted":
        console.log("[RealtimeChat] User interrupted assistant — stopping playback");
        stopAndResetAudioPlayback();
        closeReply();
        assistantResponsePending = false;
        resolveExpiredTurnWhenFinished();
        prepareRealtimeAudioOutput();
        if (currentMode === "voice" && !voiceTurnResolved) {
          void ensureMicStreamingForFollowUp();
        }
        break;

      case "response_done":
        closeReply();
        finishResponse(msg.fullText || "", msg.followupExpected === true);
        break;

      case "session_ended":
        resetRealtimeSocket();
        rejectPendingConnections(new Error("Voice session ended during setup"));
        {
          listeningWindowExpired = true;
          clearListeningWindow();
          stopMicStreaming();
          const lifecycle = turnLifecycleVersion;
          // Replies already received must be saved before the turn closes.
          void Promise.all([waitForQueuedAudio(), lastCompletion]).then(() => {
            if (lifecycle !== turnLifecycleVersion) return;
            resolveCurrentTurn();
            releaseOutsideTurnSpeech();
          });
        }
        break;

      case "assistant_work_started":
        pendingAssistantWork.add(msg.delegationId ?? "text-request");
        break;

      case "assistant_work_finished":
        pendingAssistantWork.delete(msg.delegationId ?? "text-request");
        if (msg.quiet) resolveExpiredTurnWhenFinished();
        else expectResult();
        break;

      case "user_transcript":
        // Hard-cap window is not cleared here either — it counts down from
        // activation regardless of how many user/assistant exchanges happen.
        if (msg.text?.trim()) messageHistoryManager.addMessage("user", msg.text);
        currentOnUserTranscript?.(msg.text || "");
        break;

      case "speech_started":
        // Generation can be finished while several seconds of audio remain
        // queued locally. VAD must stop that tail too.
        if (playbackSources.size > 0) {
          stopAndResetAudioPlayback();
          closeReply();
          assistantResponsePending = false;
          resolveExpiredTurnWhenFinished();
        }
        break;
      case "speech_stopped":
        // VAD fires on ambient noise too; do not touch the listening-window
        // timer here or noise will keep the mic open indefinitely.
        break;

      case "async_job_started":
        activeAgentJobs.delete(msg.domain ?? "agent");
        activeAgentJobs.set(msg.domain ?? "agent", msg.jobId);
        currentOnAsyncJobStarted?.();
        break;

      case "async_job_finished":
        activeAgentJobs.delete(msg.domain ?? "agent");
        expectResult();
        if (currentMode !== "voice" || voiceTurnResolved) {
          assistantSpeakingOutsideTurn = true;
          assistantSpeakingOutsideTurnFollowup = false;
          globalOnAsyncJobEvent?.({
            kind:
              msg.status === "error"
                ? "error"
                : msg.status === "cancelled"
                  ? "cancelled"
                  : "completed",
            domain: msg.domain,
          });
        }
        break;

      case "async_job_running":
        jobSignalAt = Date.now();
        break;

      // Stopped or replaced from elsewhere, so nothing will be spoken for it.
      case "async_job_dropped":
        activeAgentJobs.delete(msg.domain ?? "agent");
        resolveExpiredTurnWhenFinished();
        break;

      case "async_job_needs_input":
        if (currentMode !== "voice" || voiceTurnResolved) {
          assistantSpeakingOutsideTurn = true;
          assistantSpeakingOutsideTurnFollowup = true;
          globalOnAsyncJobEvent?.({ kind: "needs_input", domain: msg.domain });
        }
        break;

      case "agent_run_paused":
        console.log(
          "[RealtimeChat] Active agent run paused",
          msg.jobId ?? null
        );
        activeAgentJobs.delete(msg.domain ?? "agent");
        resolveExpiredTurnWhenFinished();
        if (currentMode === "voice" && !voiceTurnResolved) {
          void ensureMicStreamingForFollowUp();
        }
        globalOnAgentRunPaused?.({
          domain: msg.domain,
          jobId: msg.jobId,
        });
        break;

      case "command_cancelled":
        console.log(
          "[RealtimeChat] Server cancelled current command",
          msg.cancelledTvJobId ?? null
        );
        stopAndResetAudioPlayback();
        activeAgentJobs.clear();
        globalOnCommandCancelled?.({
          tvJobId: msg.cancelledTvJobId ?? null,
        });
        resolveCurrentTurn();
        break;

      case "error":
        console.error("[RealtimeChat] Error:", msg.message);
        resetRealtimeSocket();
        rejectPendingConnections(new Error(msg.message || "Realtime API error"));
        failCurrentTurn(msg.message || "Realtime API error");
        break;
    }
    if (activeAgentJobs.size === 0) stopWatchingJobSignals();
    else if (jobSignalTimer) watchJobSignals();
    if (listeningWindowExpired && ["audio_delta", "transcript_delta", "assistant_work_finished", "async_job_finished"].includes(msg.type)) {
      watchExpiredTurn();
    }
  } catch (err) {
    console.error("[RealtimeChat] Error parsing message:", err);
  }
}

export function getOutput(): AudioContext {
  if (!activeAudioCtx || activeAudioCtx.state === "closed") {
    activeAudioCtx = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: SAMPLE_RATE });
  }
  return activeAudioCtx;
}

export const announcements = new AnnouncementQueue(getOutput);

async function ensureAudioContext(): Promise<void> {
  const output = getOutput();
  if (output.state !== "running") {
    try {
      await output.resume();
    } catch (error) {
      console.error("[RealtimeChat] Failed to resume audio output:", error);
    }
  }
}

export function prepareRealtimeAudioOutput(): void {
  ensureAudioContext().catch((error) => {
    console.error("[RealtimeChat] Failed to prepare audio output:", error);
  });
}

/** Pause the active server-owned specialist run before collecting a new turn. */
/** Pause the newest job still running for this connection, if any. */
export function pauseActiveAgentRun(): void {
  const newest = [...activeAgentJobs].at(-1);
  if (newest) sendJson({ type: "pause_active_agent", domain: newest[0], jobId: newest[1] });
}

function isWsOpen(): boolean {
  return activeWs !== null && activeWs.readyState === WebSocket.OPEN;
}

function isWsConnecting(): boolean {
  return activeWs !== null && activeWs.readyState === WebSocket.CONNECTING;
}

function sendJson(payload: Record<string, unknown>): void {
  if (!isWsOpen()) return;
  activeWs!.send(JSON.stringify(payload));
}

function syncConversationHistory(): void {
  if (activeSessionReady) {
    const history = messageHistoryManager.getSessionHistory();
    sendJson({ type: "conversation_history", history, sentAt: Date.now(), conversationId: messageHistoryManager.getConversationId() });
  }
}

function sendUserText(ws: WebSocket, text: string): void {
  ws.send(JSON.stringify({ type: "user_text", text }));
  if (text.trim()) messageHistoryManager.addMessage("user", text);
}

async function startMicStreaming(): Promise<void> {
  if (activeMicStart) return activeMicStart;

  // The backend closes a muted idle session after five seconds, sooner than
  // the setup limit. Open its input before acquiring a microphone, and keep it
  // open while replacing one.
  stopMicStreaming(true);
  if (!backendInputOpen && isWsOpen()) {
    sendJson({ type: "input_start" });
    backendInputOpen = true;
  }
  const lifecycleVersion = micLifecycleVersion;
  micSetupTimer = setTimeout(() => {
    if (lifecycleVersion !== micLifecycleVersion) return;
    captureFailed("Microphone setup timed out. Check browser permissions and try again.");
  }, 10_000);

  const startPromise = (async (): Promise<void> => {
    let stream: MediaStream | null = null;
    let micContext: AudioContext | null = null;

    try {
      const acquire = () => navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      try {
        stream = await acquire();
      } catch (error) {
        // Native recognition can still hold the device briefly after abort.
        // Only retry transient contention, never a permission denial.
        if (lifecycleVersion !== micLifecycleVersion) return;
        if (!(error instanceof DOMException) || !["NotReadableError", "AbortError"].includes(error.name)) throw error;
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 350);
          cancelMicRetry = () => { clearTimeout(timer); resolve(); };
        });
        if (lifecycleVersion !== micLifecycleVersion) return;
        cancelMicRetry = undefined;
        stream = await acquire();
      }

      if (lifecycleVersion !== micLifecycleVersion || (micDeadline && Date.now() >= micDeadline)) return;

      micContext = new (
        window.AudioContext || (window as any).webkitAudioContext
      )();
      // A suspended context can leave resume() pending indefinitely. Install
      // the graph immediately so Stop and the health check can release it.
      if (micContext.state !== "running") resumeMic(micContext);

      const source = micContext.createMediaStreamSource(stream);
      const processor = micContext.createScriptProcessor(4096, 1, 1);
      const inputSampleRate = micContext.sampleRate;

      // Drop the first 300ms of captured audio so wake-word residue and the
      // mic's initial pop don't seed Azure's input buffer.
      const micOpenedAt = Date.now();
      let lastFrameAt = micOpenedAt;
      const WARMUP_MS = 300;

      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState !== "live") throw new Error("Microphone is unavailable.");
      processor.onaudioprocess = (event) => {
        if (track.muted || track.readyState !== "live" || activeMicCtx?.state !== "running") return;
        // Background tabs may delay the deadline timer.
        if (!micDeadline || Date.now() >= micDeadline) return;
        if (Date.now() - micOpenedAt < WARMUP_MS) return;
        if (!isWsOpen() || lifecycleVersion !== micLifecycleVersion) return;
        const input = event.inputBuffer.getChannelData(0);
        sendJson({
          type: "input_audio",
          audio: floatToPcm16Base64(input, inputSampleRate),
        });
        lastFrameAt = Date.now();
        const ready = onMicReady;
        onMicReady = undefined;
        ready?.();
      };

      const micOutput = micContext.createGain();
      micOutput.gain.value = 0;
      source.connect(processor);
      processor.connect(micOutput);
      micOutput.connect(micContext.destination);

      clearTimeout(micSetupTimer);
      activeMicStream = stream;
      activeMicCtx = micContext;
      activeProcessor = processor;
      activeMicOutput = micOutput;
      const observe = (target: EventTarget, name: string, callback: () => void) => {
        target.addEventListener?.(name, callback);
        micObservers.push(() => target.removeEventListener?.(name, callback));
      };
      const context = micContext;
      const recover = () => {
        if (lifecycleVersion !== micLifecycleVersion || listeningWindowExpired) return;
        void recoverCapture();
      };
      observe(track, "ended", recover);
      observe(context, "statechange", () => {
        if (context.state === "closed") recover();
        else if (context.state !== "running") resumeMic(context);
      });
      // A live track can silently stop delivering frames. A short mute is
      // normal during device changes. Give it time to recover on its own.
      micHealthTimer = setInterval(() => {
        if (Date.now() - lastFrameAt >= 5000) recover();
      }, 1000);
      stream = null;
      micContext = null;
    } finally {
      stream?.getTracks().forEach((track) => track.stop());
      await micContext?.close().catch(() => {});
    }
  })();

  activeMicStart = startPromise;
  try {
    await startPromise;
  } finally {
    if (activeMicStart === startPromise) {
      clearTimeout(micSetupTimer);
      activeMicStart = null;
    }
  }
}

function resumeMic(context: AudioContext): void {
  void context.resume().catch((error) => {
    if (activeMicCtx !== context) return;
    console.warn("Microphone resume failed", error instanceof Error ? error.name : "unknown");
  });
}

async function recoverCapture(): Promise<void> {
  if (activeMicStart || currentMode !== "voice" || listeningWindowExpired || !activeSessionReady || Date.now() >= micDeadline) return;
  const version = turnLifecycleVersion;
  try {
    if (++micRetries > 2) throw new Error("Microphone stopped sending audio. Please check the input device.");
    await startMicStreaming();
  } catch (error) {
    if (version !== turnLifecycleVersion || listeningWindowExpired) return;
    captureFailed(errorMessage(error, "Unable to reopen the microphone"));
  }
}

// Capture failure should not truncate a reply that is already on its way.
function captureFailed(message: string): void {
  currentOnError?.(message);
  listeningWindowExpired = true;
  clearListeningWindow();
  stopMicStreaming();
  watchExpiredTurn();
  resolveExpiredTurnWhenFinished();
}

async function ensureMicStreamingForFollowUp(): Promise<void> {
  if (listeningWindowExpired || activeMicStart || !activeSessionReady) return;
  if (activeMicStream?.active && activeMicCtx && activeMicCtx.state !== "closed" &&
      activeMicStream.getAudioTracks().some(track => track.readyState === "live")) {
    if (activeMicCtx.state !== "running") resumeMic(activeMicCtx);
  } else if (listeningWindowTimer) {
    await recoverCapture();
  }
}

function stopMicStreaming(keepBackendInput = false): void {
  clearTimeout(micSetupTimer);
  clearInterval(micHealthTimer);
  cancelMicRetry?.();
  cancelMicRetry = undefined;
  for (const dispose of micObservers.splice(0)) dispose();
  if (backendInputOpen && !keepBackendInput) {
    sendJson({ type: "input_end" });
    backendInputOpen = false;
  }
  micLifecycleVersion++;
  activeMicStart = null;
  if (activeProcessor) {
    activeProcessor.disconnect();
    activeProcessor.onaudioprocess = null;
    activeProcessor = null;
  }
  if (activeMicOutput) {
    activeMicOutput.disconnect();
    activeMicOutput = null;
  }
  if (activeMicStream) {
    activeMicStream.getTracks().forEach((track) => track.stop());
    activeMicStream = null;
  }
  if (activeMicCtx) {
    activeMicCtx.close().catch(() => {});
    activeMicCtx = null;
  }
}

/** Whether a job on the current connection is still running. */
export function hasPendingAgentJob(): boolean {
  return activeAgentJobs.size > 0;
}

export function stopRealtimeChat(options: { closeAudioOutput?: boolean } = {}): void {
  resolveCurrentTurn();
  // Expiring the command-mic window may leave a long answer queued. Let that
  // audio finish; the explicit Stop button must silence it immediately.
  if (options.closeAudioOutput) {
    announcements.clear();
    stopAndResetAudioPlayback();
  }
  resetRealtimeSocket();
  rejectPendingConnections(new Error("Realtime chat stopped"));
  currentMode = null;
  voiceTurnResolved = true;
  if (options.closeAudioOutput && activeAudioCtx) {
    activeAudioCtx.close().catch(() => {});
    activeAudioCtx = null;
  }
  nextPlayTime = 0;
  currentResolve = null;
  assistantSpeakingOutsideTurn = false;
  assistantSpeakingOutsideTurnFollowup = false;
  assistantResponsePending = false;
}

function resetRealtimeSocket(): void {
  replyOpen = false;
  clearResult();
  if (activeConnectTimer) clearTimeout(activeConnectTimer);
  activeConnectTimer = null;
  activeSessionReady = false;
  backendInputOpen = false;
  activeAgentJobs.clear();
  jobSignalAt = -Infinity;
  stopWatchingJobSignals();
  pendingAssistantWork.clear();
  if (!activeWs) return;

  activeWs.onclose = null;
  activeWs.onerror = null;
  activeWs.onmessage = null;
  activeWs.onopen = null;
  if (activeWs.readyState === WebSocket.OPEN || activeWs.readyState === WebSocket.CONNECTING) {
    activeWs.close();
  }
  activeWs = null;
}

function connectRealtime(): Promise<WebSocket> {
  if (isWsOpen() && activeSessionReady) {
    return Promise.resolve(activeWs!);
  }

  if (isWsOpen() || isWsConnecting()) {
    return new Promise<WebSocket>((resolve, reject) => {
      pendingConnectResolvers.push(resolve);
      pendingConnectRejectors.push(reject);
    });
  }

  return new Promise<WebSocket>((resolve, reject) => {
    const wsUrl = new URL(`${BASE_URL}/realtime-chat`, window.location.href);
    wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(wsUrl.href);
    activeWs = ws;
    activeSessionReady = false;
    pendingConnectResolvers.push(resolve);
    pendingConnectRejectors.push(reject);

    const disconnected = (message: string): void => {
      if (activeWs !== ws) return;
      resetRealtimeSocket();
      rejectPendingConnections(new Error(message));
      failCurrentTurn(message);
    };
    activeConnectTimer = setTimeout(() => {
      disconnected("Realtime connection timed out. Please try again.");
    }, 15000);

    ws.onopen = () => {
      console.log("[RealtimeChat] Connected to backend proxy");
    };

    ws.onmessage = (event) => {
      if (activeWs === ws) handleMessage(event);
    };

    ws.onerror = (err) => {
      console.error("[RealtimeChat] WebSocket error:", err);
      disconnected("Realtime websocket error");
    };

    ws.onclose = () => {
      console.log("[RealtimeChat] WebSocket closed");
      disconnected("Realtime connection closed. Listening can be restarted.");
    };
  });
}

export async function startRealtimeVoiceTurn(
  onTranscriptDelta?: (delta: string) => void,
  onDone?: (fullText: string) => void,
  onError?: (error: string) => void,
  onUserTranscript?: (text: string) => void,
  onAsyncJobStarted?: () => void,
  options: RealtimeVoiceTurnOptions = {}
): Promise<void> {
  // A new wake phrase also interrupts audio left after the previous mic window.
  // Async speech is already arriving for this turn, so preserve its queue and
  // its completion, which may already be waiting for playback to drain.
  const inheritingReply = assistantSpeakingOutsideTurn;
  const inheritedCompletion = completionVersion;
  resolveCurrentTurn();
  // An open mic stops the backend's signals.
  stopWatchingJobSignals();
  if (inheritingReply) completionVersion = inheritedCompletion;
  else stopAndResetAudioPlayback();
  const lifecycleVersion = ++turnLifecycleVersion;
  currentOnTranscriptDelta = onTranscriptDelta;
  currentOnDone = onDone;
  currentOnError = onError;
  currentOnUserTranscript = onUserTranscript;
  currentOnAsyncJobStarted = onAsyncJobStarted;
  currentOnListeningWindowChange = options.onListeningWindowChange;
  announcements.setBusy(true);
  assistantSpeakingOutsideTurn = false;
  assistantSpeakingOutsideTurnFollowup = false;
  micRetries = 0;
  micDeadline = 0;
  onMicReady = options.onMicReady;
  currentMode = "voice";
  voiceTurnResolved = false;
  listeningWindowExpired = false;
  assistantResponsePending = inheritingReply;
  clearListeningWindow();

  return new Promise<void>((resolve) => {
    currentResolve = resolve;

    const fail = (error: unknown): void => {
      if (lifecycleVersion !== turnLifecycleVersion) return;
      currentOnError?.(errorMessage(error, "Realtime connection error"));
      stopMicStreaming();
      resolveCurrentTurn();
    };

    (async () => {
      try {
        // Do not block capture on an autoplay-suspended output device.
        prepareRealtimeAudioOutput();
        await Promise.resolve();
        if (lifecycleVersion !== turnLifecycleVersion) return;
        const ws = await connectRealtime();
        if (lifecycleVersion !== turnLifecycleVersion) return;
        try {
          await startMicStreaming();
        } catch (error) {
          // A setup timeout has already reported this failure.
          if (lifecycleVersion !== turnLifecycleVersion || listeningWindowExpired) return;
          captureFailed(errorMessage(error, "Unable to open the microphone"));
          return;
        }
        if (lifecycleVersion !== turnLifecycleVersion || listeningWindowExpired) return;
        startListeningWindow(LISTENING_WINDOW_MS);
        if (options.initialText?.trim()) {
          sendUserText(ws, options.initialText.trim());
        }
      } catch (error) {
        fail(error);
      }
    })();
  });
}

export function startRealtimeChat(
  text: string,
  onTranscriptDelta?: (delta: string) => void,
  onDone?: (fullText: string) => void,
  onError?: (error: string) => void
): Promise<void> {
  resolveCurrentTurn();
  const lifecycleVersion = ++turnLifecycleVersion;
  // Update per-request callbacks
  currentOnTranscriptDelta = onTranscriptDelta;
  currentOnDone = onDone;
  currentOnError = onError;

  announcements.setBusy(true);
  stopAndResetAudioPlayback();
  currentMode = "text";
  voiceTurnResolved = true;
  clearListeningWindow();

  const sendText = async (): Promise<void> => {
    prepareRealtimeAudioOutput();
    await Promise.resolve();
    if (lifecycleVersion !== turnLifecycleVersion) return;
    const ws = await connectRealtime();
    if (lifecycleVersion !== turnLifecycleVersion) return;
    sendUserText(ws, text);
  };

  return new Promise<void>((resolve) => {
    currentResolve = resolve;
    sendText()
      .catch(async (error) => {
        if (lifecycleVersion !== turnLifecycleVersion) return;
        console.warn("[RealtimeChat] Retrying text turn after connection issue:", error);
        resetRealtimeSocket();
        try {
          await sendText();
        } catch (retryError) {
          if (lifecycleVersion !== turnLifecycleVersion) return;
          currentOnError?.(errorMessage(retryError, "Realtime connection error"));
          resolveCurrentTurn();
        }
      });
  });
}
