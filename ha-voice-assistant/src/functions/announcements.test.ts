import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AnnouncementQueue } from "./announcements";

const sdk = vi.hoisted(() => ({
  create: vi.fn(),
  speak: vi.fn(),
  close: vi.fn(),
}));
vi.mock("../utils/config", () => ({ getSpeechToken: async () => ({ token: "test", region: "test" }) }));
vi.mock("microsoft-cognitiveservices-speech-sdk", () => ({
  SpeechConfig: { fromAuthorizationToken: () => ({}) },
  SpeechSynthesisOutputFormat: { Audio16Khz128KBitRateMonoMp3: 1 },
  ResultReason: { SynthesizingAudioCompleted: 1 },
  SpeechSynthesizer: class {
    constructor(...args: unknown[]) { sdk.create(...args); }
    speakTextAsync = sdk.speak;
    close = sdk.close;
  },
}));

const result = { reason: 1, audioData: new ArrayBuffer(16) };
const source = () => ({
  onended: null as (() => void) | null,
  connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(),
});
const context = {
  state: "running",
  resume: vi.fn(),
  decodeAudioData: vi.fn(async () => ({ duration: 2 })),
  createBufferSource: vi.fn(source),
};
let queue: AnnouncementQueue;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  context.state = "running";
  sdk.speak.mockImplementation((_text, done) => done(result));
  queue = new AnnouncementQueue(() => context as unknown as AudioContext);
});
afterEach(() => {
  queue.clear();
  vi.useRealTimers();
});

test("SDK speaker is disabled and consecutive messages wait for playback to end", async () => {
  queue.enqueue("First & only");
  queue.enqueue("First & only");
  queue.enqueue("Second");
  await vi.advanceTimersByTimeAsync(0);
  expect(sdk.create).toHaveBeenCalledExactlyOnceWith(expect.anything(), null);
  expect(sdk.speak.mock.calls[0][0]).toBe("First & only");
  expect(sdk.close).toHaveBeenCalledOnce();
  const first = context.createBufferSource.mock.results[0].value;
  expect(first.start).toHaveBeenCalledOnce();
  first.onended();
  await vi.advanceTimersByTimeAsync(0);
  expect(sdk.speak.mock.calls.map(([text]) => text)).toEqual(["First & only", "Second"]);
  expect(context.createBufferSource).toHaveBeenCalledTimes(2);
  queue.clear();
  await vi.advanceTimersByTimeAsync(0);
  expect(context.createBufferSource.mock.results[1].value.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("voice takes priority and announcements arriving during the turn wait", async () => {
  queue.enqueue("In progress");
  await vi.advanceTimersByTimeAsync(0);
  queue.setBusy(true);
  queue.enqueue("Later");
  await vi.advanceTimersByTimeAsync(0);
  expect(context.createBufferSource.mock.results[0].value.stop).toHaveBeenCalledOnce();
  expect(sdk.speak).toHaveBeenCalledOnce();
  queue.setBusy(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(sdk.speak.mock.calls[1][0]).toBe("Later");
});

test("Stop cancels unfinished synthesis and drops queued messages", async () => {
  sdk.speak.mockImplementationOnce(() => {});
  queue.enqueue("Slow");
  queue.enqueue("Waiting");
  await vi.advanceTimersByTimeAsync(0);
  queue.clear();
  sdk.speak.mock.calls[0][1](result);
  await vi.advanceTimersByTimeAsync(0);
  expect(sdk.close).toHaveBeenCalledOnce();
  expect(sdk.create).toHaveBeenCalledOnce();
  expect(context.createBufferSource).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("a suspended speaker cannot block subsequent playback forever", async () => {
  context.state = "suspended";
  context.resume.mockImplementationOnce(() => new Promise(() => {}));
  queue.enqueue("Stuck");
  await vi.advanceTimersByTimeAsync(30001);
  context.state = "running";
  queue.enqueue("Recovered");
  await vi.advanceTimersByTimeAsync(0);
  expect(context.createBufferSource).toHaveBeenCalledOnce();
  expect(sdk.close).toHaveBeenCalledTimes(2);
});
