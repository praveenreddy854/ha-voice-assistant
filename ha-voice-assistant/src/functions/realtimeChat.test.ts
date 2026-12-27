import { afterEach, beforeEach, expect, test, vi } from "vitest";

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => { this.readyState = 3; });
  constructor(readonly url: string) { FakeWebSocket.instances.push(this); }
  ready() {
    this.readyState = 1;
    this.onmessage?.({ data: JSON.stringify({ type: "session_ready" }) });
  }
}

let framesEnabled = true;
class FakeAudioContext extends EventTarget {
  static instances: FakeAudioContext[] = [];
  constructor() { super(); FakeAudioContext.instances.push(this); }
  state = "running";
  sampleRate = 48000;
  currentTime = 0;
  destination = {};
  close = vi.fn(async () => { this.state = "closed"; });
  resume = vi.fn(async () => { this.state = "running"; });
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
  createScriptProcessor = vi.fn(() => {
    const processor = {
      connect: vi.fn(),
      disconnect: vi.fn(() => clearInterval(timer)),
      onaudioprocess: null as ((event: unknown) => void) | null,
    };
    const timer = setInterval(() => {
      if (framesEnabled && this.state === "running") {
        processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(16) } });
      }
    }, 1000);
    return processor;
  });
  createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }));
  createBuffer = vi.fn((_channels: number, length: number, sampleRate: number) => ({
    duration: length / sampleRate,
    getChannelData: () => new Float32Array(length),
  }));
  createBufferSource = vi.fn(() => ({
    buffer: null, onended: null, connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(),
  }));
}

let chat: typeof import("./realtimeChat");
let stopTrack = vi.fn();
let getUserMedia = vi.fn<() => Promise<MediaStream>>();
const makeStream = () => {
  const track = Object.assign(new EventTarget(), { stop: stopTrack, readyState: "live", muted: false });
  return { active: true, getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
};

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  localStorage.clear();
  FakeWebSocket.instances = [];
  FakeAudioContext.instances = [];
  framesEnabled = true;
  stopTrack = vi.fn();
  getUserMedia = vi.fn(async () => makeStream());
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  chat = await import("./realtimeChat");
  // History expiration is exercised on access; ignore its background cleanup.
  vi.clearAllTimers();
});

afterEach(() => {
  chat.stopRealtimeChat({ closeAudioOutput: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("a dropped text connection resolves the turn and allows a fresh connection", async () => {
  const onError = vi.fn();
  const turn = chat.startRealtimeChat("test", undefined, undefined, onError);
  await vi.advanceTimersByTimeAsync(0);
  const first = FakeWebSocket.instances[0];
  first.ready();
  await vi.advanceTimersByTimeAsync(0);
  const oldClose = first.onclose!;
  oldClose();
  await turn;
  expect(onError).toHaveBeenCalledTimes(1);

  const next = chat.startRealtimeChat("next");
  await vi.advanceTimersByTimeAsync(0);
  const second = FakeWebSocket.instances[1];
  oldClose(); // A late close from the old socket must not tear down the new one.
  second.ready();
  await vi.advanceTimersByTimeAsync(0);
  expect(second.send).toHaveBeenCalledWith(JSON.stringify({ type: "user_text", text: "next" }));
  chat.stopRealtimeChat();
  await next;
});

test("session setup times out and resolves instead of leaving the mic stuck", async () => {
  const onError = vi.fn();
  const turn = chat.startRealtimeVoiceTurn(undefined, undefined, onError);
  await vi.advanceTimersByTimeAsync(15001);
  await turn;
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError.mock.calls[0][0]).toContain("timed out");
  expect(getUserMedia).not.toHaveBeenCalled();
});

test("stopping during getUserMedia releases a late stream and does not restart the turn", async () => {
  let release!: (stream: MediaStream) => void;
  getUserMedia.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  const turn = chat.startRealtimeVoiceTurn();
  await vi.advanceTimersByTimeAsync(0);
  FakeWebSocket.instances[0].ready();
  await vi.advanceTimersByTimeAsync(0);
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  chat.stopRealtimeChat();
  await turn;
  release(makeStream());
  await vi.advanceTimersByTimeAsync(0);
  expect(stopTrack).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("the command mic closes after 30 seconds and a disconnect resolves it immediately", async () => {
  const turn = chat.startRealtimeVoiceTurn();
  await vi.advanceTimersByTimeAsync(0);
  FakeWebSocket.instances[0].ready();
  await vi.advanceTimersByTimeAsync(31001);
  await turn;
  expect(stopTrack).toHaveBeenCalledTimes(1);

  const next = chat.startRealtimeVoiceTurn();
  await vi.advanceTimersByTimeAsync(0);
  FakeWebSocket.instances[0].onclose?.();
  await next;
  expect(stopTrack).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

test("stopping before audio preparation finishes creates no late websocket", async () => {
  const turn = chat.startRealtimeVoiceTurn();
  chat.stopRealtimeChat();
  await vi.advanceTimersByTimeAsync(0);
  await turn;
  expect(FakeWebSocket.instances).toHaveLength(0);
  expect(getUserMedia).not.toHaveBeenCalled();
});

test("a suspended command audio context is resumed for a follow-up", async () => {
  const turn = chat.startRealtimeVoiceTurn();
  await vi.advanceTimersByTimeAsync(0);
  const socket = FakeWebSocket.instances[0];
  socket.ready();
  await vi.advanceTimersByTimeAsync(0);
  const microphone = FakeAudioContext.instances[1];
  microphone.state = "suspended";
  socket.onmessage?.({ data: JSON.stringify({ type: "assistant_interrupted" }) });
  await vi.advanceTimersByTimeAsync(0);
  expect(microphone.resume).toHaveBeenCalledTimes(1);
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  chat.stopRealtimeChat();
  await turn;
});

test("an asynchronous job response error releases the paused wake-word listener", async () => {
  const turn = chat.startRealtimeVoiceTurn();
  await vi.advanceTimersByTimeAsync(0);
  const socket = FakeWebSocket.instances[0];
  socket.ready();
  await vi.advanceTimersByTimeAsync(31001);
  await turn;
  const onJob = vi.fn();
  const onSpeechEnd = vi.fn();
  chat.setAsyncJobEventHandler(onJob);
  chat.setAsyncAssistantSpeechEndHandler(onSpeechEnd);
  socket.onmessage?.({ data: JSON.stringify({ type: "async_job_finished", status: "completed" }) });
  expect(onJob).toHaveBeenCalledTimes(1);
  socket.onmessage?.({ data: JSON.stringify({ type: "error", message: "Upstream disconnected" }) });
  expect(onSpeechEnd).toHaveBeenCalledWith({ followupExpected: false });
  expect(vi.getTimerCount()).toBe(0);
});

function receive(message: Record<string, unknown>) {
  FakeWebSocket.instances[0].onmessage?.({ data: JSON.stringify(message) });
}

async function beginVoice(onDone = vi.fn(), initialText?: string) {
  const turn = chat.startRealtimeVoiceTurn(undefined, onDone, undefined, undefined, undefined, { initialText });
  await vi.advanceTimersByTimeAsync(0);
  FakeWebSocket.instances[0].ready();
  await vi.advanceTimersByTimeAsync(0);
  return { turn, output: FakeAudioContext.instances[0] };
}

test("a text exchange is restored before the next wake-word command on a new connection", async () => {
  const first = chat.startRealtimeChat("Turn on the bedroom light");
  await vi.advanceTimersByTimeAsync(0);
  FakeWebSocket.instances[0].ready();
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: "response_done", fullText: "The bedroom light is on." });
  await first;
  chat.stopRealtimeChat();

  const next = chat.startRealtimeVoiceTurn(undefined, undefined, undefined, undefined, undefined, { initialText: "Turn it off" });
  await vi.advanceTimersByTimeAsync(0);
  const socket = FakeWebSocket.instances[1];
  socket.ready();
  await vi.advanceTimersByTimeAsync(0);
  const sent = socket.send.mock.calls.map(([raw]) => JSON.parse(raw));
  expect(sent[0]).toEqual({ type: "conversation_history", conversationId: expect.any(String), sentAt: expect.any(Number), history: [
    { role: "user", content: "Turn on the bedroom light", createdAt: expect.any(Number) },
    { role: "assistant", content: "The bedroom light is on.", createdAt: expect.any(Number) },
  ] });
  expect(sent.at(-1)).toEqual({ type: "user_text", text: "Turn it off" });
  chat.stopRealtimeChat();
  await next;
});

test("spoken conversation survives a reload with its original timestamps and expires after five minutes", async () => {
  const startedAt = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(startedAt);
  const { turn } = await beginVoice();
  receive({ type: "user_transcript", text: "What is the weather in Boston?" });
  receive({ type: "response_done", fullText: "It is sunny in Boston." });
  await vi.advanceTimersByTimeAsync(0);
  chat.stopRealtimeChat();
  await turn;
  const stored = JSON.parse(localStorage.getItem("voiceAssistantMessageHistory") || "null");
  expect(stored.messages.map(({ content }: { content: string }) => content)).toEqual([
    "What is the weather in Boston?", "It is sunny in Boston.",
  ]);

  await vi.advanceTimersByTimeAsync(4 * 60_000);
  now.mockReturnValue(startedAt + 4 * 60_000);
  vi.resetModules();
  chat = await import("./realtimeChat");
  vi.clearAllTimers();
  const next = chat.startRealtimeChat("And tomorrow?");
  await vi.advanceTimersByTimeAsync(0);
  FakeWebSocket.instances[1].ready();
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(FakeWebSocket.instances[1].send.mock.calls[0][0])).toEqual({
    type: "conversation_history",
    conversationId: localStorage.getItem("voiceAssistantConversationId"),
    sentAt: startedAt + 4 * 60_000,
    history: stored.messages.map(({ role, content, timestamp }: { role: string; content: string; timestamp: number }) => ({ role, content, createdAt: timestamp })),
  });
  chat.stopRealtimeChat();
  await next;

  await vi.advanceTimersByTimeAsync(60_001);
  now.mockReturnValue(startedAt + 5 * 60_000 + 1);
  const expired = chat.startRealtimeChat("What about now?");
  await vi.advanceTimersByTimeAsync(0);
  FakeWebSocket.instances[2].ready();
  await vi.advanceTimersByTimeAsync(0);
  const restored = JSON.parse(FakeWebSocket.instances[2].send.mock.calls[0][0]);
  expect(restored).toEqual({ type: "conversation_history", conversationId: expect.any(String), sentAt: startedAt + 5 * 60_000 + 1, history: [
    { role: "user", content: "And tomorrow?", createdAt: expect.any(Number) },
  ] });
  chat.stopRealtimeChat();
  await expired;
});

test("completed spoken exchanges update command context on the same connection", async () => {
  const { turn } = await beginVoice();
  receive({ type: "user_transcript", text: "Use the bedroom light" });
  receive({ type: "response_done", fullText: "Okay, the bedroom light." });
  await vi.advanceTimersByTimeAsync(0);
  const updates = FakeWebSocket.instances[0].send.mock.calls.map(([raw]) => JSON.parse(raw)).filter((event) => event.type === "conversation_history");
  expect(updates.at(-1).history.map((item: { content: string }) => item.content)).toEqual([
    "Use the bedroom light", "Okay, the bedroom light.",
  ]);
  chat.stopRealtimeChat();
  await turn;
});

function queueSpeech(seconds: number) {
  receive({ type: "audio_delta", audio: btoa("\0".repeat(24000 * 2 * seconds)) });
}

test("a command captured with the wake phrase opens the mic before requesting its spoken response", async () => {
  let release!: (stream: MediaStream) => void;
  getUserMedia.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
  const { turn } = await beginVoice(vi.fn(), "tell me a story");
  const socket = FakeWebSocket.instances[0];
  const request = JSON.stringify({ type: "user_text", text: "tell me a story" });
  expect(socket.send).not.toHaveBeenCalledWith(request);
  release(makeStream());
  await vi.advanceTimersByTimeAsync(0);
  expect(socket.send).toHaveBeenCalledWith(request);
  expect(stopTrack).not.toHaveBeenCalled();
  chat.stopRealtimeChat();
  await turn;
});

test("generation completion keeps the same microphone streaming through buffered playback and follow-up", async () => {
  const onDone = vi.fn();
  const { turn } = await beginVoice(onDone);
  queueSpeech(10);
  receive({ type: "response_done", fullText: "A long answer" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(stopTrack).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10000);
  expect(onDone).toHaveBeenCalledWith("A long answer");
  expect(stopTrack).not.toHaveBeenCalled();
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  chat.stopRealtimeChat();
  await turn;
});

test.each(["assistant_interrupted", "speech_started"])("%s stops every buffered chunk after generation and invalidates the old completion", async (type) => {
  const onDone = vi.fn();
  const { turn, output } = await beginVoice(onDone);
  queueSpeech(10);
  queueSpeech(10);
  receive({ type: "response_done", fullText: "The interrupted answer" });
  await vi.advanceTimersByTimeAsync(1000);
  receive({ type });
  await vi.advanceTimersByTimeAsync(0);
  for (const source of output.createBufferSource.mock.results) {
    expect(source.value.stop).toHaveBeenCalledTimes(1);
  }
  expect(onDone).not.toHaveBeenCalled();
  expect(stopTrack).not.toHaveBeenCalled();
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem("voiceAssistantMessageHistory")).not.toContain("The interrupted answer");

  queueSpeech(1);
  receive({ type: "response_done", fullText: "A new answer" });
  await vi.advanceTimersByTimeAsync(1200);
  expect(onDone).toHaveBeenCalledExactlyOnceWith("A new answer");
  await vi.advanceTimersByTimeAsync(20000);
  expect(onDone).toHaveBeenCalledTimes(1);
  chat.stopRealtimeChat();
  await turn;
});

test("stop acknowledgement drains playback and resolves the voice turn without a late completion", async () => {
  const onDone = vi.fn();
  const { turn, output } = await beginVoice(onDone);
  queueSpeech(10);
  receive({ type: "response_done", fullText: "Unheard answer" });
  receive({ type: "command_cancelled" });
  await turn;
  expect(output.createBufferSource.mock.results[0].value.stop).toHaveBeenCalledTimes(1);
  expect(stopTrack).toHaveBeenCalledTimes(1);
  expect(onDone).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("the mic cap stops input while speech keeps streaming and waits for the playback tail", async () => {
  const onDone = vi.fn();
  const { turn, output } = await beginVoice(onDone);
  let resolved = false;
  void turn.then(() => { resolved = true; });
  queueSpeech(40);
  await vi.advanceTimersByTimeAsync(30001);
  expect(stopTrack).toHaveBeenCalledTimes(1);
  expect(resolved).toBe(false);
  expect(FakeWebSocket.instances[0].close).not.toHaveBeenCalled();
  expect(output.createBufferSource.mock.results[0].value.stop).not.toHaveBeenCalled();
  output.currentTime = 30;
  queueSpeech(5); // More speech arrives after the microphone deadline.
  receive({ type: "response_done", fullText: "The whole answer" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(resolved).toBe(false);
  expect(onDone).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(14200);
  await turn;
  expect(onDone).toHaveBeenCalledExactlyOnceWith("The whole answer");
  expect(resolved).toBe(true);
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  for (const source of output.createBufferSource.mock.results) expect(source.value.stop).not.toHaveBeenCalled();
});

test("GPT Live audio uses server timing gaps while leaving the microphone open", async () => {
  const { turn, output } = await beginVoice();
  const audio = btoa("\0".repeat(4800));
  receive({ type: "audio_delta", audio, startMs: 1000, endMs: 1100 });
  receive({ type: "audio_delta", audio, startMs: 2000, endMs: 2100 });
  const first = output.createBufferSource.mock.results[0].value;
  const second = output.createBufferSource.mock.results[1].value;
  expect(second.start.mock.calls[0][0] - first.start.mock.calls[0][0]).toBeCloseTo(1);
  expect(stopTrack).not.toHaveBeenCalled();
  receive({ type: "response_done", fullText: "Short answer" });
  await vi.advanceTimersByTimeAsync(31001);
  await turn;
  expect(FakeWebSocket.instances[0].send).toHaveBeenCalledWith(JSON.stringify({ type: "input_end" }));
});

test("the mic cap waits for delegated reasoning before its speech begins", async () => {
  const onDone = vi.fn();
  const { turn } = await beginVoice(onDone);
  let resolved = false;
  void turn.then(() => { resolved = true; });
  receive({ type: "assistant_work_started", delegationId: "d1" });
  await vi.advanceTimersByTimeAsync(30001);
  expect(stopTrack).toHaveBeenCalledTimes(1);
  expect(resolved).toBe(false);
  receive({ type: "assistant_work_finished", delegationId: "d1" });
  await vi.advanceTimersByTimeAsync(0);
  expect(resolved).toBe(false);
  queueSpeech(1);
  receive({ type: "response_done", fullText: "The final result" });
  await vi.advanceTimersByTimeAsync(1200);
  // A separate result could still follow, so the turn allows a short grace.
  await vi.advanceTimersByTimeAsync(2001);
  await turn;
  expect(onDone).toHaveBeenCalledExactlyOnceWith("The final result");
  expect(getUserMedia).toHaveBeenCalledTimes(1);
});

test("a Stop action still cuts speech and resolves an expired microphone turn immediately", async () => {
  const { turn, output } = await beginVoice();
  queueSpeech(40);
  await vi.advanceTimersByTimeAsync(30001);
  chat.stopRealtimeChat({ closeAudioOutput: true });
  await turn;
  expect(output.createBufferSource.mock.results[0].value.stop).toHaveBeenCalledTimes(1);
  expect(FakeWebSocket.instances[0].close).toHaveBeenCalledTimes(1);
});

test("the ready cue waits for a dispatched frame, then an ended track recovers without replaying the command", async () => {
  const stream = makeStream();
  getUserMedia.mockResolvedValueOnce(stream);
  const onMicReady = vi.fn();
  const turn = chat.startRealtimeVoiceTurn(undefined, undefined, undefined, undefined, undefined,
    { onMicReady, initialText: "lights on" });
  await vi.advanceTimersByTimeAsync(0);
  const socket = FakeWebSocket.instances[0];
  socket.ready();
  await vi.advanceTimersByTimeAsync(999);
  expect(onMicReady).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onMicReady).toHaveBeenCalledOnce();
  const track = stream.getAudioTracks()[0];
  track.dispatchEvent(new Event("ended"));
  track.dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  expect(onMicReady).toHaveBeenCalledOnce();
  const sent = socket.send.mock.calls.map(([raw]) => JSON.parse(raw).type);
  expect(sent.filter(type => type === "user_text")).toHaveLength(1);
  expect(sent.filter(type => type.startsWith("input_"))).toEqual([
    "input_start", "input_audio", "input_audio",
  ]);
  receive({ type: "agent_run_paused" });
  await vi.advanceTimersByTimeAsync(29001);
  await turn;
  expect(stopTrack).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

test("short mutes recover in place, persistent mute replaces the track", async () => {
  const trackStream = makeStream();
  const track = trackStream.getAudioTracks()[0];
  getUserMedia.mockResolvedValueOnce(trackStream);
  const { turn } = await beginVoice();
  Object.assign(track, { muted: true });
  await vi.advanceTimersByTimeAsync(3000);
  Object.assign(track, { muted: false });
  await vi.advanceTimersByTimeAsync(3000);
  expect(getUserMedia).toHaveBeenCalledOnce();
  Object.assign(track, { muted: true });
  await vi.advanceTimersByTimeAsync(5100);
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  chat.stopRealtimeChat();
  await turn;
  expect(vi.getTimerCount()).toBe(0);
});

test("a stuck permission prompt times out and a late grant cannot start capture", async () => {
  let release!: (stream: MediaStream) => void;
  getUserMedia.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const error = vi.fn();
  const turn = chat.startRealtimeVoiceTurn(undefined, undefined, error);
  await vi.advanceTimersByTimeAsync(0);
  FakeWebSocket.instances[0].ready();
  await vi.advanceTimersByTimeAsync(10001);
  await turn;
  expect(error).toHaveBeenCalledWith(expect.stringContaining("timed out"));
  release(makeStream());
  await vi.advanceTimersByTimeAsync(0);
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("an apparently live mic with no frames has bounded retries and releases the turn", async () => {
  framesEnabled = false;
  const { turn } = await beginVoice();
  await vi.advanceTimersByTimeAsync(15001);
  await turn;
  expect(getUserMedia).toHaveBeenCalledTimes(3);
  expect(stopTrack).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

test("an interrupted response with no replacement cannot block wake rearming", async () => {
  const { turn } = await beginVoice();
  queueSpeech(8);
  receive({ type: "response_done", fullText: "interrupted" });
  receive({ type: "speech_started" });
  await vi.advanceTimersByTimeAsync(31001);
  await turn;
  expect(vi.getTimerCount()).toBe(0);
});

test("a half-open socket cannot hold an expired turn indefinitely", async () => {
  const { turn } = await beginVoice();
  receive({ type: "assistant_work_started", delegationId: "lost" });
  await vi.advanceTimersByTimeAsync(120001);
  await turn;
  expect(stopTrack).toHaveBeenCalledOnce();
  expect(FakeWebSocket.instances[0].close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("brief device contention during wake handoff retries once before sending the command", async () => {
  getUserMedia.mockRejectedValueOnce(new DOMException("Device busy", "NotReadableError"));
  const { turn } = await beginVoice(vi.fn(), "volume down");
  await vi.advanceTimersByTimeAsync(350);
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  const sent = FakeWebSocket.instances[0].send.mock.calls.map(([raw]) => JSON.parse(raw).type);
  expect(sent.filter(type => type === "user_text")).toHaveLength(1);
  chat.stopRealtimeChat();
  await turn;
  expect(vi.getTimerCount()).toBe(0);
});

test("Stop cancels a pending microphone retry", async () => {
  getUserMedia.mockRejectedValueOnce(new DOMException("Device busy", "AbortError"));
  const { turn } = await beginVoice();
  chat.stopRealtimeChat();
  await turn;
  await vi.advanceTimersByTimeAsync(1000);
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("a suspended mic context resumes without waiting for a server response", async () => {
  const { turn } = await beginVoice();
  const mic = FakeAudioContext.instances[1];
  mic.state = "suspended";
  mic.dispatchEvent(new Event("statechange"));
  expect(mic.resume).toHaveBeenCalledOnce();
  expect(getUserMedia).toHaveBeenCalledOnce();
  chat.stopRealtimeChat();
  await turn;
});

test("the realtime proxy follows a configured HTTPS backend and path", async () => {
  vi.stubEnv("VITE_API_BASE_URL", "https://voice.example.test/custom/api/");
  try {
    vi.resetModules();
    chat = await import("./realtimeChat");
    const { turn } = await beginVoice();
    expect(FakeWebSocket.instances[0].url).toBe("wss://voice.example.test/custom/api/realtime-chat");
    chat.stopRealtimeChat({ closeAudioOutput: true });
    await turn;
  } finally {
    vi.unstubAllEnvs();
  }
});

test("a replacement stream granted after the mic deadline is immediately released", async () => {
  const stream = makeStream();
  getUserMedia.mockResolvedValueOnce(stream);
  const { turn } = await beginVoice();
  await vi.advanceTimersByTimeAsync(29000);
  let release!: (stream: MediaStream) => void;
  getUserMedia.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  stream.getAudioTracks()[0].dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(2001);
  await turn;
  release(makeStream());
  await vi.advanceTimersByTimeAsync(0);
  expect(stopTrack).toHaveBeenCalledTimes(2);
  expect(FakeAudioContext.instances).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

const sentTypes = () => FakeWebSocket.instances[0].send.mock.calls.map(([raw]) => JSON.parse(raw).type as string);

test("backend input stays open while a replacement microphone is acquired and closes if that fails", async () => {
  const stream = makeStream();
  getUserMedia.mockResolvedValueOnce(stream);
  const { turn } = await beginVoice();
  getUserMedia.mockImplementationOnce(() => new Promise(() => {}));
  stream.getAudioTracks()[0].dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(9000);
  // The backend closes a muted idle session after five seconds.
  expect(sentTypes()).not.toContain("input_end");
  await vi.advanceTimersByTimeAsync(1001);
  await turn;
  expect(sentTypes().filter(type => type === "input_end")).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

async function finishFirstTurnThenSpeakOutsideIt() {
  const { turn, output } = await beginVoice();
  await vi.advanceTimersByTimeAsync(31001);
  await turn;
  receive({ type: "async_job_finished", status: "completed" });
  queueSpeech(5);
  return output;
}

test("a reply that finishes generating during the wake handoff still completes in the inherited turn", async () => {
  await finishFirstTurnThenSpeakOutsideIt();
  receive({ type: "response_done", fullText: "The job is done" });
  const onDone = vi.fn();
  const next = chat.startRealtimeVoiceTurn(undefined, onDone);
  await vi.advanceTimersByTimeAsync(6000);
  expect(onDone).toHaveBeenCalledExactlyOnceWith("The job is done");
  expect(localStorage.getItem("voiceAssistantMessageHistory")).toContain("The job is done");
  await vi.advanceTimersByTimeAsync(25001);
  await next;
  expect(vi.getTimerCount()).toBe(0);
});

test("a new command still discards the completion of a reply it interrupted", async () => {
  const oldDone = vi.fn(), newDone = vi.fn();
  const { turn } = await beginVoice(oldDone);
  queueSpeech(5);
  receive({ type: "response_done", fullText: "Interrupted answer" });
  const next = chat.startRealtimeVoiceTurn(undefined, newDone);
  await turn;
  await vi.advanceTimersByTimeAsync(6000);
  expect(oldDone).not.toHaveBeenCalled();
  expect(newDone).not.toHaveBeenCalled();
  chat.stopRealtimeChat();
  await next;
});

test("a failed microphone handoff lets the inherited reply finish before announcements resume", async () => {
  const output = await finishFirstTurnThenSpeakOutsideIt();
  getUserMedia.mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
  const setBusy = vi.spyOn(chat.announcements, "setBusy");
  const onDone = vi.fn(), onError = vi.fn();
  let resolved = false;
  const next = chat.startRealtimeVoiceTurn(undefined, onDone, onError).then(() => { resolved = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(onError).toHaveBeenCalledOnce();
  expect(resolved).toBe(false);
  // The new turn marks speech busy; nothing may release it during playback.
  expect(setBusy.mock.calls.at(-1)).toEqual([true]);
  receive({ type: "response_done", fullText: "The job is done" });
  await vi.advanceTimersByTimeAsync(6000);
  await next;
  expect(onDone).toHaveBeenCalledExactlyOnceWith("The job is done");
  expect(setBusy.mock.calls.at(-1)).toEqual([false]);
  expect(output.createBufferSource.mock.results[0].value.stop).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("a session that closes during an async reply after a text turn releases announcements once audio drains", async () => {
  const text = chat.startRealtimeChat("Start the job");
  await vi.advanceTimersByTimeAsync(0);
  FakeWebSocket.instances[0].ready();
  await vi.advanceTimersByTimeAsync(0);
  receive({ type: "response_done", fullText: "On it" });
  await text;
  const onSpeechEnd = vi.fn();
  chat.setAsyncAssistantSpeechEndHandler(onSpeechEnd);
  receive({ type: "async_job_finished", status: "completed" });
  const setBusy = vi.spyOn(chat.announcements, "setBusy");
  queueSpeech(5);
  receive({ type: "session_ended" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(setBusy.mock.calls.at(-1)).toEqual([true]);
  expect(onSpeechEnd).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(setBusy.mock.calls.at(-1)).toEqual([false]);
  expect(onSpeechEnd).toHaveBeenCalledExactlyOnceWith({ followupExpected: false });
});

test("a new turn on an open socket reopens backend input before waiting for the microphone", async () => {
  const { turn } = await beginVoice();
  await vi.advanceTimersByTimeAsync(31001);
  await turn;
  expect(sentTypes().at(-1)).toBe("input_end");
  let release!: (stream: MediaStream) => void;
  getUserMedia.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const next = chat.startRealtimeVoiceTurn();
  await vi.advanceTimersByTimeAsync(0);
  expect(sentTypes().at(-1)).toBe("input_start");
  await vi.advanceTimersByTimeAsync(6000);
  release(makeStream());
  await vi.advanceTimersByTimeAsync(0);
  expect(sentTypes().filter(type => type === "input_start")).toHaveLength(2);
  chat.stopRealtimeChat();
  await next;
  expect(sentTypes().at(-1)).toBe("input_end");
  expect(vi.getTimerCount()).toBe(0);
});

test("a reply first heard just after the mic cutoff is not lost", async () => {
  const onDone = vi.fn();
  const { turn } = await beginVoice(onDone);
  let resolved = false;
  void turn.then(() => { resolved = true; });
  await vi.advanceTimersByTimeAsync(30001);
  expect(stopTrack).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(500);
  expect(resolved).toBe(false);
  receive({ type: "transcript_delta", text: "Late" });
  await vi.advanceTimersByTimeAsync(2000);
  expect(resolved).toBe(false);
  receive({ type: "response_done", fullText: "Late" });
  await vi.advanceTimersByTimeAsync(0);
  await turn;
  expect(onDone).toHaveBeenCalledWith("Late");
  expect(vi.getTimerCount()).toBe(0);
});

test("an earlier reply finishing just after the mic cutoff does not cut off the next one", async () => {
  const onDone = vi.fn();
  const { turn } = await beginVoice(onDone);
  let resolved = false;
  void turn.then(() => { resolved = true; });
  await vi.advanceTimersByTimeAsync(29900);
  receive({ type: "transcript_delta", text: "First" });
  await vi.advanceTimersByTimeAsync(300);
  receive({ type: "response_done", fullText: "First" });
  await vi.advanceTimersByTimeAsync(300);
  expect(onDone).toHaveBeenCalledWith("First");
  expect(resolved).toBe(false);
  receive({ type: "transcript_delta", text: "Second" });
  await vi.advanceTimersByTimeAsync(2000);
  expect(resolved).toBe(false);
  receive({ type: "response_done", fullText: "Second" });
  await vi.advanceTimersByTimeAsync(0);
  await turn;
  expect(onDone).toHaveBeenLastCalledWith("Second");
  expect(vi.getTimerCount()).toBe(0);
});

test("an idle turn returns to wake listening one second after the mic cutoff", async () => {
  const { turn } = await beginVoice();
  let resolved = false;
  void turn.then(() => { resolved = true; });
  await vi.advanceTimersByTimeAsync(30999);
  expect(resolved).toBe(false);
  await vi.advanceTimersByTimeAsync(2);
  expect(resolved).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test("a reply still draining when the next one starts is saved without ending the turn", async () => {
  const onDone = vi.fn();
  const { turn } = await beginVoice(onDone);
  let resolved = false;
  void turn.then(() => { resolved = true; });
  await vi.advanceTimersByTimeAsync(29000);
  queueSpeech(4);
  receive({ type: "response_done", fullText: "First" });
  await vi.advanceTimersByTimeAsync(500);
  receive({ type: "transcript_delta", text: "Second" });
  await vi.advanceTimersByTimeAsync(6000);
  expect(onDone).toHaveBeenCalledExactlyOnceWith("First");
  expect(localStorage.getItem("voiceAssistantMessageHistory")).toContain("First");
  expect(resolved).toBe(false);
  receive({ type: "response_done", fullText: "Second" });
  await vi.advanceTimersByTimeAsync(6000);
  await turn;
  expect(onDone.mock.calls).toEqual([["First"], ["Second"]]);
  expect(vi.getTimerCount()).toBe(0);
});

test("a silent reply finishing in the previous reply's drain cushion waits its turn", async () => {
  const onDone = vi.fn();
  const { turn, output } = await beginVoice(onDone);
  await vi.advanceTimersByTimeAsync(29000);
  queueSpeech(4);
  const source = output.createBufferSource.mock.results[0].value;
  const endsInMs = Math.round((source.start.mock.calls[0][0] + 4) * 1000);
  receive({ type: "response_done", fullText: "First" });
  await vi.advanceTimersByTimeAsync(1000);
  receive({ type: "transcript_delta", text: "Second" });
  await vi.advanceTimersByTimeAsync(endsInMs - 1000 + 20);
  // Playback has ended, but the first reply's 100 ms cushion has not.
  output.currentTime = endsInMs / 1000 + 0.02;
  (source.onended as unknown as () => void)();
  expect(onDone).not.toHaveBeenCalled();
  receive({ type: "response_done", fullText: "Second" });
  await vi.advanceTimersByTimeAsync(0);
  expect(onDone).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  await turn;
  expect(onDone.mock.calls).toEqual([["First"], ["Second"]]);
  expect(vi.getTimerCount()).toBe(0);
});

test("a session closing in the drain cushion still saves every received reply", async () => {
  const onDone = vi.fn();
  const { turn, output } = await beginVoice(onDone);
  queueSpeech(4);
  const source = output.createBufferSource.mock.results[0].value;
  const endsInMs = Math.round((source.start.mock.calls[0][0] + 4) * 1000);
  receive({ type: "response_done", fullText: "First" });
  await vi.advanceTimersByTimeAsync(1000);
  receive({ type: "transcript_delta", text: "Second" });
  await vi.advanceTimersByTimeAsync(endsInMs - 1000 + 20);
  output.currentTime = endsInMs / 1000 + 0.02;
  (source.onended as unknown as () => void)();
  receive({ type: "response_done", fullText: "Second" });
  receive({ type: "session_ended" });
  await vi.advanceTimersByTimeAsync(200);
  await turn;
  expect(onDone.mock.calls).toEqual([["First"], ["Second"]]);
  const history = localStorage.getItem("voiceAssistantMessageHistory");
  expect(history).toContain("First");
  expect(history).toContain("Second");
  expect(vi.getTimerCount()).toBe(0);
});

for (const kind of ["delegated work", "an async job"]) test(`an earlier reply draining after the mic cutoff does not drop the result of ${kind}`, async () => {
  const onDone = vi.fn();
  const { turn } = await beginVoice(onDone);
  let resolved = false;
  void turn.then(() => { resolved = true; });
  if (kind === "an async job") receive({ type: "async_job_started", domain: "tv" });
  await vi.advanceTimersByTimeAsync(29000);
  queueSpeech(4);
  receive({ type: "response_done", fullText: "First" });
  await vi.advanceTimersByTimeAsync(500);
  receive(kind === "an async job"
    ? { type: "async_job_finished", domain: "tv", status: "completed" }
    : { type: "assistant_work_started", delegationId: "next" });
  await vi.advanceTimersByTimeAsync(6000);
  expect(onDone).toHaveBeenCalledExactlyOnceWith("First");
  if (kind === "delegated work") receive({ type: "assistant_work_finished", delegationId: "next" });
  await vi.advanceTimersByTimeAsync(0);
  expect(resolved).toBe(false);
  receive({ type: "transcript_delta", text: "Second" });
  receive({ type: "response_done", fullText: "Second" });
  await vi.advanceTimersByTimeAsync(6000);
  await turn;
  expect(onDone.mock.calls).toEqual([["First"], ["Second"]]);
  expect(vi.getTimerCount()).toBe(0);
});

// Each order ends with the work announced, then its result spoken as "Second".
for (const kind of ["work", "job"] as const) for (const order of ["work starts first", "work finishes first"]) {
  test(`an earlier reply completing around new results keeps the turn open: ${kind}, ${order}`, async () => {
    const onDone = vi.fn();
    const { turn } = await beginVoice(onDone);
    let resolved = false;
    void turn.then(() => { resolved = true; });
    const start = () => receive(kind === "job" ? { type: "async_job_started", domain: "tv" } : { type: "assistant_work_started", delegationId: "next" });
    const finish = () => receive(kind === "job" ? { type: "async_job_finished", domain: "tv", status: "completed" } : { type: "assistant_work_finished", delegationId: "next" });
    // Late enough that the checks below run after the mic cutoff and its grace.
    await vi.advanceTimersByTimeAsync(29500);
    queueSpeech(1);
    start();
    if (order === "work finishes first") finish();
    receive({ type: "response_done", fullText: "First" });
    await vi.advanceTimersByTimeAsync(1950);
    if (order === "work starts first") {
      await vi.advanceTimersByTimeAsync(5000);
      finish();
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(onDone).toHaveBeenCalledExactlyOnceWith("First");
    expect(resolved).toBe(false);
    receive({ type: "transcript_delta", text: "Second" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(resolved).toBe(false);
    receive({ type: "response_done", fullText: "Second" });
    await vi.advanceTimersByTimeAsync(6000);
    await turn;
    expect(onDone.mock.calls).toEqual([["First"], ["Second"]]);
    expect(vi.getTimerCount()).toBe(0);
  });
}

test("a result spoken inside the reply already in progress releases the turn after a short grace", async () => {
  const { turn } = await beginVoice();
  let resolved = false;
  void turn.then(() => { resolved = true; });
  receive({ type: "assistant_work_started", delegationId: "merged" });
  await vi.advanceTimersByTimeAsync(31500);
  receive({ type: "transcript_delta", text: "Checking." });
  receive({ type: "assistant_work_finished", delegationId: "merged" });
  receive({ type: "transcript_delta", text: " It is sunny." });
  receive({ type: "response_done", fullText: "Checking. It is sunny." });
  await vi.advanceTimersByTimeAsync(1999);
  expect(resolved).toBe(false);
  await vi.advanceTimersByTimeAsync(2);
  expect(resolved).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test("a result announced mid-reply outside a turn still releases the turn that inherits it", async () => {
  const { turn } = await beginVoice();
  await vi.advanceTimersByTimeAsync(31001);
  await turn;
  receive({ type: "transcript_delta", text: "Earlier" });
  receive({ type: "async_job_finished", status: "completed" });
  receive({ type: "response_done", fullText: "Earlier and done" });
  const next = chat.startRealtimeVoiceTurn();
  await vi.advanceTimersByTimeAsync(31001);
  await next;
  expect(vi.getTimerCount()).toBe(0);
});

for (const [name, events] of Object.entries({
  "two delegated results": [{ type: "assistant_work_finished", delegationId: "a" }, { type: "assistant_work_finished", delegationId: "b" }],
  "a fast job finishing before its acknowledgment": [{ type: "async_job_finished", domain: "tv", status: "completed" }, { type: "assistant_work_finished", delegationId: "a" }],
})) test(`the turn stays open until both replies are spoken for ${name}`, async () => {
  const onDone = vi.fn();
  const { turn } = await beginVoice(onDone);
  let resolved = false;
  void turn.then(() => { resolved = true; });
  receive({ type: "assistant_work_started", delegationId: "a" });
  if (name.startsWith("two")) receive({ type: "assistant_work_started", delegationId: "b" });
  await vi.advanceTimersByTimeAsync(32000);
  for (const event of events) receive(event);
  for (const text of ["On it.", "Done."]) {
    await vi.advanceTimersByTimeAsync(1500);
    expect(resolved).toBe(false);
    receive({ type: "transcript_delta", text });
    receive({ type: "response_done", fullText: text });
  }
  await vi.advanceTimersByTimeAsync(2001);
  await turn;
  expect(onDone.mock.calls).toEqual([["On it."], ["Done."]]);
  expect(vi.getTimerCount()).toBe(0);
});

test("a quiet duplicate completion does not wait for speech", async () => {
  const { turn } = await beginVoice();
  let resolved = false;
  void turn.then(() => { resolved = true; });
  receive({ type: "assistant_work_started", delegationId: "a" });
  await vi.advanceTimersByTimeAsync(32000);
  expect(resolved).toBe(false);
  receive({ type: "assistant_work_finished", delegationId: "a", quiet: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(resolved).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test("an unrelated reply after finished work does not hide the result that follows", async () => {
  const onDone = vi.fn();
  const { turn } = await beginVoice(onDone);
  let resolved = false;
  void turn.then(() => { resolved = true; });
  receive({ type: "assistant_work_started", delegationId: "a" });
  await vi.advanceTimersByTimeAsync(32000);
  receive({ type: "assistant_work_finished", delegationId: "a" });
  for (const text of ["One moment.", "It is sunny."]) {
    receive({ type: "transcript_delta", text });
    receive({ type: "response_done", fullText: text });
    await vi.advanceTimersByTimeAsync(1900);
    expect(resolved).toBe(false);
  }
  await vi.advanceTimersByTimeAsync(101);
  expect(resolved).toBe(true);
  expect(onDone.mock.calls).toEqual([["One moment."], ["It is sunny."]]);
  expect(vi.getTimerCount()).toBe(0);
});

test("a job dropped after the mic cutoff ends the turn without waiting for a result", async () => {
  const { turn } = await beginVoice();
  let resolved = false;
  void turn.then(() => { resolved = true; });
  receive({ type: "async_job_started", domain: "tv" });
  await vi.advanceTimersByTimeAsync(32000);
  expect(resolved).toBe(false);
  receive({ type: "async_job_dropped", domain: "tv" });
  await vi.advanceTimersByTimeAsync(0);
  expect(resolved).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

for (const alive of [true, false]) test(`a job quiet for 90 seconds ${alive ? "keeps its connection and still reports" : "on a dead connection resets it"}`, async () => {
  const onJob = vi.fn();
  chat.setAsyncJobEventHandler(onJob);
  const { turn } = await beginVoice();
  let resolved = false;
  void turn.then(() => { resolved = true; }, () => { resolved = true; });
  receive({ type: "async_job_started", domain: "tv" });
  await vi.advanceTimersByTimeAsync(30000);
  const socket = FakeWebSocket.instances[0];
  for (let i = 0; i < 17; i++) {
    await vi.advanceTimersByTimeAsync(5000);
    if (alive) receive({ type: "async_job_running" });
  }
  expect(resolved).toBe(false);
  await vi.advanceTimersByTimeAsync(5001);
  expect(resolved).toBe(true);
  if (alive) {
    receive({ type: "async_job_finished", domain: "tv", status: "completed" });
    expect(onJob).toHaveBeenCalledExactlyOnceWith({ kind: "completed", domain: "tv" });
  } else expect(socket.onmessage).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

async function handOffRunningJob() {
  const { turn } = await beginVoice();
  receive({ type: "async_job_started", domain: "tv" });
  await vi.advanceTimersByTimeAsync(30000);
  for (let i = 0; i < 18; i++) {
    receive({ type: "async_job_running" });
    await vi.advanceTimersByTimeAsync(5000);
  }
  await turn;
  return FakeWebSocket.instances[0];
}

test("a connection that goes silent after a job is handed off is replaced on the next turn", async () => {
  const socket = await handOffRunningJob();
  receive({ type: "async_job_running" });
  await vi.advanceTimersByTimeAsync(14999);
  expect(socket.onmessage).not.toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(socket.onmessage).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  void chat.startRealtimeVoiceTurn();
  await vi.advanceTimersByTimeAsync(0);
  expect(FakeWebSocket.instances).toHaveLength(2);
});

test("a new turn stops waiting for job signals, which an open mic suspends", async () => {
  const socket = await handOffRunningJob();
  void chat.startRealtimeVoiceTurn();
  await vi.advanceTimersByTimeAsync(20000);
  expect(socket.onmessage).not.toBeNull();
  expect(FakeWebSocket.instances).toHaveLength(1);
});

test("a wake pause names the newest running job and stops tracking it once acknowledged", async () => {
  const { turn } = await beginVoice();
  let resolved = false;
  void turn.then(() => { resolved = true; });
  const socket = FakeWebSocket.instances[0];
  const pauses = () => socket.send.mock.calls.map(([raw]) => JSON.parse(raw as string)).filter(({ type }) => type === "pause_active_agent");
  receive({ type: "async_job_started", domain: "home_assistant", jobId: "ha-job" });
  receive({ type: "async_job_started", domain: "tv", jobId: "tv-job" });
  chat.pauseActiveAgentRun();
  receive({ type: "agent_run_paused", domain: "tv", jobId: "tv-job" });
  chat.pauseActiveAgentRun();
  expect(pauses()).toEqual([
    { type: "pause_active_agent", domain: "tv", jobId: "tv-job" },
    { type: "pause_active_agent", domain: "home_assistant", jobId: "ha-job" },
  ]);
  await vi.advanceTimersByTimeAsync(32000);
  expect(resolved).toBe(false);
  receive({ type: "agent_run_paused", domain: "home_assistant", jobId: "ha-job" });
  await vi.advanceTimersByTimeAsync(0);
  expect(resolved).toBe(true);
});

test("a wake after a silent connection was dropped pauses nothing", async () => {
  await handOffRunningJob();
  await vi.advanceTimersByTimeAsync(15000);
  chat.pauseActiveAgentRun();
  await vi.advanceTimersByTimeAsync(0);
  expect(chat.hasPendingAgentJob()).toBe(false);
  expect(FakeWebSocket.instances).toHaveLength(1);
});
