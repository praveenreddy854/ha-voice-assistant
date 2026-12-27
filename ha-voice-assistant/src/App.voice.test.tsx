import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import App from "./App";
import { playPing } from "./functions/chime";

vi.mock("./functions/chime", () => ({ playPing: vi.fn() }));
vi.mock("./components/TeachingModeUI", () => ({ default: () => null }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function startAssistant(getUserMedia: unknown) {
  vi.useFakeTimers();
  let wake!: Recognition;
  const sockets: Socket[] = [];
  class Recognition {
    onresult?: (event: unknown) => void;
    onstart?: () => void;
    onend?: () => void;
    start() { wake = this; this.onstart?.(); }
    abort() { this.onend?.(); }
  }
  const send = vi.fn();
  class Socket {
    static OPEN = 1;
    readyState = 1;
    send = send;
    close = vi.fn();
    onmessage?: (event: { data: string }) => void;
    constructor() {
      sockets.push(this);
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "session_ready" }) }));
    }
  }
  const processor = { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null as null | ((event: unknown) => void) };
  class Context extends EventTarget {
    state = "running";
    sampleRate = 48000;
    createMediaStreamSource() { return { connect: vi.fn() }; }
    createScriptProcessor() { return processor; }
    createGain() { return { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }; }
    async close() {}
  }
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("SpeechRecognition", Recognition);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("EventSource", class extends EventTarget { close() {} });
  vi.stubGlobal("AudioContext", Context);
  const { unmount } = render(<App />);
  await act(async () => { fireEvent.click(screen.getByText("Start Voice Assistant")); });
  const wakeUp = () => act(async () => {
    const result = Object.assign([{ transcript: "Hey Assistant?" }], { isFinal: true });
    wake.onresult?.({ results: [result], resultIndex: 0 });
  });
  return { unmount, send, processor, sockets, wakeUp, currentWake: () => wake };
}

function microphone() {
  const track = Object.assign(new EventTarget(), { readyState: "live", stop: vi.fn() });
  return { track, stream: { active: true, getAudioTracks: () => [track], getTracks: () => [track] } };
}

test("a bare wake waits for real input, then a failed capture rearms wake recognition", async () => {
  const { track, stream } = microphone();
  const { unmount, send, processor, wakeUp, currentWake } = await startAssistant(vi.fn().mockResolvedValueOnce(stream)
    .mockRejectedValue(new DOMException("Disconnected", "NotFoundError")));
  const original = currentWake();
  await wakeUp();
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(send.mock.calls.some(([raw]) => JSON.parse(raw).type === "user_text")).toBe(false);
  expect(playPing).not.toHaveBeenCalled();
  await act(async () => {
    processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(16) } });
  });
  expect(playPing).toHaveBeenCalledOnce();
  expect(screen.getByText(/Listening for commands/)).toBeVisible();
  await act(async () => { track.dispatchEvent(new Event("ended")); });
  expect(track.stop).toHaveBeenCalledOnce();
  expect(currentWake()).not.toBe(original);
  expect(screen.getByText("Listening for wake word...")).toBeVisible();
  unmount();
});

test("a second long job can still report after the first job's follow-up turn ends", async () => {
  const { unmount, send, processor, sockets, wakeUp } = await startAssistant(vi.fn(async () => microphone().stream));
  const receive = (message: Record<string, unknown>) => sockets[0].onmessage?.({ data: JSON.stringify(message) });
  const runQuietly = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) await act(async () => {
      processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(16) } });
      if (i % 5 === 0) receive({ type: "async_job_running" });
      await vi.advanceTimersByTimeAsync(1000);
    });
  };
  await wakeUp();
  await runQuietly(2);
  await act(async () => {
    receive({ type: "async_job_started", domain: "tv" });
    receive({ type: "async_job_started", domain: "home_assistant" });
  });
  await runQuietly(125);
  expect(screen.getByText("Listening for wake word...")).toBeVisible();
  await act(async () => { receive({ type: "async_job_finished", domain: "tv", status: "completed" }); });
  await runQuietly(2);
  expect(screen.getByText(/Listening for commands/)).toBeVisible();
  await act(async () => {
    receive({ type: "transcript_delta", text: "Done." });
    receive({ type: "response_done", fullText: "Done." });
  });
  await runQuietly(125);
  expect(screen.getByText("Listening for wake word...")).toBeVisible();
  expect(sockets[0].close).not.toHaveBeenCalled();
  // The first job finishing must not stop a wake phrase pausing the second.
  await wakeUp();
  expect(send.mock.calls.filter(([raw]) => JSON.parse(raw).type === "pause_active_agent")).toHaveLength(1);
  await runQuietly(125);
  await act(async () => { receive({ type: "async_job_finished", domain: "home_assistant", status: "completed" }); });
  await runQuietly(2);
  expect(screen.getByText(/Listening for commands/)).toBeVisible();
  expect(sockets).toHaveLength(1);
  unmount();
});
