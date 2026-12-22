import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import App from "./App";
import { playPing } from "./functions/chime";

vi.mock("./functions/chime", () => ({ playPing: vi.fn() }));
vi.mock("./components/TeachingModeUI", () => ({ default: () => null }));
vi.mock("./skills/gestures/HandGestureDetector", () => ({ default: () => null }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test("a bare wake waits for real input, then a failed capture rearms wake recognition", async () => {
  vi.useFakeTimers();
  let wake!: Recognition;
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
  const track = Object.assign(new EventTarget(), { readyState: "live", stop: vi.fn() });
  const getUserMedia = vi.fn().mockResolvedValueOnce({
    active: true, getAudioTracks: () => [track], getTracks: () => [track],
  }).mockRejectedValue(new DOMException("Disconnected", "NotFoundError"));
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("SpeechRecognition", Recognition);
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("EventSource", class extends EventTarget { close() {} });
  vi.stubGlobal("AudioContext", Context);
  const { unmount } = render(<App />);
  await act(async () => { fireEvent.click(screen.getByText("Start Voice Assistant")); });
  const original = wake;
  const result = Object.assign([{ transcript: "Hey Assistant?" }], { isFinal: true });
  await act(async () => { wake.onresult?.({ results: [result], resultIndex: 0 }); });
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
  expect(wake).not.toBe(original);
  expect(screen.getByText("Listening for wake word...")).toBeVisible();
  unmount();
});
