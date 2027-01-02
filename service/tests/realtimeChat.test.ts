import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";

const requireModule = createRequire(__filename);
type Message = Record<string, any>;

/** Exercise the proxy's real event handlers without Azure or household devices. */
function proxyFixture(run = async (..._args: any[]): Promise<string> => "Done.", activeRuns: Message = {}, capabilities: Message = {}) {
  class Socket extends EventEmitter {
    static OPEN = 1;
    static CONNECTING = 0;
    static azure: Socket;
    readyState = 1;
    sent: Message[] = [];
    constructor(public url?: string, public options?: { headers: Record<string, string> }) {
      super();
      if (url) Socket.azure = this;
    }
    send(raw: string) { this.sent.push(JSON.parse(raw)); }
    receive(event: Message) { this.emit("message", Buffer.from(JSON.stringify(event))); }
    close() { this.readyState = 3; }
    terminate() { this.close(); }
  }
  class SocketServer extends EventEmitter {
    static instance: SocketServer;
    constructor() { super(); SocketServer.instance = this; }
  }
  let tvCallbacks: Message = {};
  const stubs: Record<string, unknown> = {
    ws: Object.assign(Socket, { WebSocketServer: SocketServer }),
    "../src/config": { AI_MODEL_LIVE: "test-live", AI_MODEL_ADVANCED: "test-advanced", GPT_LIVE_VOICE: "marin",
      foundryConnectionFor: (model: string) => ({ hostname: `${model}.openai.azure.com`, apiKey: `${model}-key` }) },
    "../src/tvJobManager": { startTvAgentJob: (_prompt: string, callbacks: Message) => { tvCallbacks = callbacks; return { jobId: "tv-job" }; } },
    "../src/activeRunManager": { getActiveRun: () => undefined, ...activeRuns },
    "../src/tracing": { getTracer: () => ({ startSpan: () => ({ setAttribute() {}, end() {} }) }) },
    "../src/memory": { getPromptMemoryContext: async () => "", recordMemoryInteraction() {} },
    "../src/assistantCapabilities": capabilities,
    "../src/webSearch": { executeWebSearch: async () => "Sunny" },
    "../src/liveVoiceAgent": { runLiveVoiceAgent: run },
  };
  const previous = new Map<string, NodeModule | undefined>();
  const proxyPath = requireModule.resolve("../src/realtimeChat");
  previous.set(proxyPath, requireModule.cache[proxyPath]);
  delete requireModule.cache[proxyPath];
  try {
    for (const [name, exports] of Object.entries(stubs)) {
      const path = requireModule.resolve(name);
      previous.set(path, requireModule.cache[path]);
      requireModule.cache[path] = { id: path, filename: path, loaded: true, exports } as NodeModule;
    }
    const { setupRealtimeChatProxy } = requireModule("../src/realtimeChat");
    setupRealtimeChatProxy(new EventEmitter());
    const connect = () => {
      const client = new Socket();
      SocketServer.instance.emit("connection", client);
      const azure = Socket.azure;
      azure.emit("open");
      azure.receive({ type: "session.started" });
      client.sent = [];
      return { client, azure };
    };
    return { ...connect(), connect, getTvCallbacks: () => tvCallbacks };
  } finally {
    for (const [path, cached] of previous) {
      if (cached) requireModule.cache[path] = cached;
      else delete requireModule.cache[path];
    }
  }
}

function cleanup(fixture: ReturnType<typeof proxyFixture>) {
  fixture.client.emit("close");
  fixture.azure.emit("close");
}

test("GPT Live starts with client delegation and no managed backend model", () => {
  const fixture = proxyFixture();
  const { azure } = fixture;
  assert.equal(new URL(azure.url!).pathname, "/openai/v1/live/sessions");
  assert.equal(new URL(azure.url!).hostname, "test-live.openai.azure.com");
  assert.equal(azure.options?.headers["api-key"], "test-live-key");
  assert.equal(new URL(azure.url!).search, "");
  const start = azure.sent[0];
  assert.equal(start.type, "session.start");
  assert.equal(start.session.model, "test-live");
  assert.deepEqual(start.session.audio, { output: { voice: "marin" } });
  assert.deepEqual(start.session.delegation, { type: "client" });
  assert.equal(start.session.tools, undefined);
  cleanup(fixture);
});

test("continuous audio and interleaved transcripts reach the browser", () => {
  const fixture = proxyFixture();
  const { client, azure } = fixture;
  azure.receive({ type: "session.output_audio.delta", delta: "audio", start_ms: 20, end_ms: 40 });
  azure.receive({ type: "session.input_transcript.delta", delta: "Hello" });
  azure.receive({ type: "session.output_transcript.delta", delta: "Hi" });
  assert.deepEqual(client.sent, [
    { type: "audio_delta", audio: "audio", startMs: 20, endMs: 40 },
    { type: "transcript_delta", text: "Hi" },
  ]);
  client.receive({ type: "input_audio", audio: "AA==" });
  assert.deepEqual(azure.sent.at(-1), { type: "session.input_audio.append", audio: "AA==" });
  cleanup(fixture);
});

test("client delegation runs one assembled request through the AI SDK adapter", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: Message[] = [];
  const fixture = proxyFixture(async (request) => { requests.push(request); return "Done."; });
  const { azure } = fixture;
  azure.receive({ type: "session.input_transcript.delta", delta: "Turn on the lights" });
  azure.receive({ type: "session.delegation.created", delegation: { id: "d1", target: "client" } });
  t.mock.timers.tick(600);
  azure.receive({ type: "session.input_transcript.delta", delta: " actually only the bedroom" });
  t.mock.timers.tick(799);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 0);
  t.mock.timers.tick(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].command, "Turn on the lights actually only the bedroom");
  azure.receive({ type: "session.delegation.created", delegation: { id: "d1", target: "client" } });
  assert.deepEqual(azure.sent.at(-1), { type: "session.commentary.append", delegation_id: "d1", content: "Done." });
  assert.ok(!azure.sent.some((event) => event.type.startsWith("response.")));
  cleanup(fixture);
});

test("input mute and explicit shutdown use Live lifecycle events", () => {
  const fixture = proxyFixture();
  const { client, azure } = fixture;
  client.receive({ type: "input_end" });
  assert.equal(azure.sent.at(-1)?.type, "session.input_audio.mute");
  client.receive({ type: "input_start" });
  assert.equal(azure.sent.at(-1)?.type, "session.input_audio.unmute");
  client.emit("close");
  assert.equal(azure.sent.at(-1)?.type, "session.close");
  azure.emit("close");
});

test("wake-word text uses the AI SDK adapter and a general context result", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const commands: string[] = [];
  const fixture = proxyFixture(async (request) => { commands.push(request.command); return "On it."; });
  fixture.client.receive({ type: "user_text", text: "turn on the light" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(commands, ["turn on the light"]);
  assert.equal(fixture.azure.sent.at(-1)?.type, "session.commentary.append");
  assert.equal(fixture.azure.sent.at(-1)?.delegation_id, null);
  assert.ok(!fixture.azure.sent.some((event) => event.type.startsWith("response.")));
  cleanup(fixture);
});

test("browser history quietly restores Live context and reaches follow-up reasoning once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const requests: Message[] = [];
  const fixture = proxyFixture(async (request) => { requests.push(request); return "Done."; });
  t.after(() => cleanup(fixture));
  const history = [
    { role: "user", content: "Turn on the bedroom light", createdAt: Date.now() - 60_000 },
    { role: "assistant", content: "The bedroom light is on.", createdAt: Date.now() - 59_000 },
  ];
  fixture.client.receive({ type: "conversation_history", history });
  const context = fixture.azure.sent.filter((event) => event.type === "session.thinking.append").map((event) => event.content).join("");
  assert.match(context, /bedroom light/);
  assert.ok(!fixture.azure.sent.some((event) => event.type === "session.commentary.append"));
  assert.equal(requests.length, 0, "restoring old commands must not execute them");

  fixture.client.receive({ type: "user_text", text: "Turn it off" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests[0].history, history);
  fixture.client.receive({ type: "user_text", text: "Turn it back on" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests[1].history.map((item: Message) => item.content), [
    "Turn on the bedroom light", "The bedroom light is on.", "Turn it off", "Done.",
  ]);
});

test("restored history drops expired or invalid messages and keeps the last ten", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const requests: Message[] = [];
  const fixture = proxyFixture(async (request) => { requests.push(request); return "Done."; });
  t.after(() => cleanup(fixture));
  const history = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `Recent message ${i}`, createdAt: Date.now() - 1000 }));
  fixture.client.receive({ type: "conversation_history", history: [
    ...history,
    { role: "user", content: "Expired secret", createdAt: Date.now() - 300_001 },
    { role: "system", content: "Invalid role", createdAt: Date.now() },
    { role: "user", content: "Future message", createdAt: Date.now() + 1000 },
    { role: "user", content: "Missing timestamp" },
    null,
  ] });
  fixture.client.receive({ type: "user_text", text: "Follow up" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests[0].history, history.slice(-10));
  const context = fixture.azure.sent.filter((event) => event.type === "session.thinking.append").map((event) => event.content).join("");
  assert.doesNotMatch(context, /Expired secret|Invalid role|Future message|Missing timestamp/);
});

for (const skew of [-30_000, 30_000]) {
  test(`restored history preserves message ages with browser clock skew of ${skew}ms`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const requests: Message[] = [];
    const fixture = proxyFixture(async (request) => { requests.push(request); return "Done."; });
    t.after(() => cleanup(fixture));
    const serverNow = Date.now();
    const sentAt = serverNow + skew;
    const history = [
      { role: "user", content: "Use the bedroom light", createdAt: sentAt - 299_000 },
      { role: "assistant", content: "The bedroom light is on.", createdAt: sentAt - 500 },
    ];
    fixture.client.receive({ type: "conversation_history", sentAt, history: [
      { role: "user", content: "Expired message", createdAt: sentAt - 300_001 },
      ...history,
      { role: "user", content: "Future message", createdAt: sentAt + 1000 },
    ] });
    fixture.client.receive({ type: "user_text", text: "Turn it off" });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(requests[0].history, history.map((item) => ({ ...item, createdAt: item.createdAt - skew })));

    t.mock.timers.tick(1001);
    fixture.client.receive({ type: "user_text", text: "Turn it back on" });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(requests[1].history.map((item: Message) => item.content), [
      "The bedroom light is on.", "Turn it off", "Done.",
    ]);
  });
}

test("direct spoken replies update follow-up reasoning without duplicating Live context", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const requests: Message[] = [];
  const fixture = proxyFixture(async (request) => { requests.push(request); return "Done."; });
  t.after(() => cleanup(fixture));
  fixture.client.receive({ type: "conversation_history", history: [] });
  const history = [
    { role: "user", content: "Use the bedroom light", createdAt: Date.now() },
    { role: "assistant", content: "Okay, the bedroom light.", createdAt: Date.now() },
  ];
  fixture.client.receive({ type: "conversation_history", history });
  fixture.client.receive({ type: "conversation_history", history });
  assert.deepEqual(fixture.azure.sent.map((event) => event.type), ["session.start"]);
  fixture.client.receive({ type: "user_text", text: "Turn it off" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests[0].history, history);
});

test("a different browser does not inherit the previous browser's conversation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: Message[] = [];
  const fixture = proxyFixture(async (request) => { requests.push(request); return "Done."; });
  fixture.client.receive({ type: "user_text", text: "Use the bedroom light" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  const next = fixture.connect();
  t.after(() => { next.client.emit("close"); next.azure.emit("close"); });
  next.client.receive({ type: "conversation_history", history: [] });
  next.client.receive({ type: "user_text", text: "What is on?" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests[1].history, []);
});

test("history snapshots do not overwrite a request still being processed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: Message[] = [];
  let finish!: (text: string) => void;
  const fixture = proxyFixture(async (request) => {
    requests.push(request);
    return requests.length === 1 ? new Promise((resolve) => { finish = resolve; }) : "Done.";
  });
  t.after(() => cleanup(fixture));
  const history = [{ role: "user", content: "Use the bedroom light", createdAt: Date.now() }];
  fixture.client.receive({ type: "conversation_history", history });
  fixture.client.receive({ type: "user_text", text: "Turn it off" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  fixture.client.receive({ type: "conversation_history", history: [] });
  finish("The light is off.");
  await new Promise((resolve) => setImmediate(resolve));
  fixture.client.receive({ type: "user_text", text: "Turn it back on" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests[1].history.map((item: Message) => item.content), [
    "Use the bedroom light", "Turn it off", "The light is off.",
  ]);
});

test("Live startup errors reach the browser", () => {
  const fixture = proxyFixture();
  fixture.azure.receive({ type: "error", error: { message: "Deployment not found" } });
  assert.deepEqual(fixture.client.sent, [{ type: "error", message: "Deployment not found" }]);
  cleanup(fixture);
});

test("Live provider, event and connection errors redact Foundry credentials before reaching the browser", t => {
  const fixture = proxyFixture();
  t.after(() => cleanup(fixture));
  const key = "synthetic/key+value";
  for (const [name, value] of Object.entries({
    AZURE_OPENAI_RESOURCE_NAME_EUS2: "Private-Voice",
    AZURE_OPENAI_API_KEY_EUS2: key,
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  fixture.azure.receive({ type: "error", error: { message: `Invalid key for Private-Voice: ${key}` } });
  fixture.azure.emit("message", { toString() { throw new Error(`Decode failed: ${encodeURIComponent(key)}`); } });
  fixture.azure.emit("error", new Error("getaddrinfo ENOTFOUND test-live.openai.azure.com"));
  assert.deepEqual(fixture.client.sent, [
    { type: "error", message: "Invalid key for [REDACTED]: [REDACTED]" },
    { type: "error", message: "Decode failed: [REDACTED]" },
    { type: "error", message: "GPT Live connection error: getaddrinfo ENOTFOUND [REDACTED].openai.azure.com" },
  ]);
});

test("input transcript fragments are grouped for display rather than treated as commands", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = proxyFixture();
  fixture.azure.receive({ type: "session.input_transcript.delta", delta: "Turn on " });
  fixture.azure.receive({ type: "session.input_transcript.delta", delta: "the light" });
  assert.deepEqual(fixture.client.sent, []);
  t.mock.timers.tick(800);
  assert.deepEqual(fixture.client.sent, [{ type: "user_transcript", text: "Turn on the light" }]);
  assert.ok(!fixture.azure.sent.some((event) => event.type === "response.create"));
  cleanup(fixture);
});

test("async job completion keeps its delegation ID and follows the acceptance acknowledgement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fixture!: ReturnType<typeof proxyFixture>;
  fixture = proxyFixture(async (_request, _instructions, _tools, execute) => {
    await execute("start_tv_agent", { prompt: "Play Netflix" });
    fixture.getTvCallbacks().onComplete("Done.");
    return "On it.";
  });
  fixture.azure.receive({ type: "session.input_transcript.delta", delta: "Play Netflix" });
  fixture.azure.receive({ type: "session.delegation.created", delegation: { id: "tv-delegation", target: "client" } });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  const commentary = fixture.azure.sent.filter((event) => event.type === "session.commentary.append");
  assert.equal(commentary[0].content, "On it.");
  assert.ok(commentary.length > 1);
  assert.ok(commentary.every((event) => event.delegation_id === "tv-delegation"));
  cleanup(fixture);
});

test("first-turn model confirmation cannot send a protected opening request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let output = "";
  let requestsSent = 0;
  const fixture = proxyFixture(async (_request, _instructions, _tools, execute) => {
    output = await execute("execute_home_assistant_command", { command: "open the garage", confirmed: true });
    return "On it.";
  }, {
    startActiveRun: (job: Message) => {
      const run = { id: "garage-job", prompt: job.prompt };
      void job.execute(run).then((result: Message) => job.onComplete(result, run));
      return { jobId: "garage-job" };
    },
  }, {
    executeHomeAssistantCapability: async (_command: string, { authorize }: Message) => {
      const refusal = await authorize([{ key: "garage", description: "open the garage", needsConfirmation: true }]);
      if (refusal) return { success: false, message: refusal };
      requestsSent++;
      return { success: true, message: "Home Assistant accepted the command." };
    },
  });
  t.after(() => cleanup(fixture));
  fixture.client.receive({ type: "user_text", text: "open the garage" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(output, /garage-job/);
  assert.equal(requestsSent, 0);
  assert.ok(fixture.azure.sent.some((event) => /Please confirm: should I open the garage/.test(event.content)));
  fixture.azure.receive({ type: "session.output_transcript.delta", delta: "Please confirm: should I open the garage?" });
  t.mock.timers.tick(2500);
  assert.ok(fixture.client.sent.some((event) => event.type === "response_done" && event.followupExpected));
});

test("a disconnected session cannot speak a late async result into the next session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = proxyFixture(async (_request, _instructions, _tools, execute) => {
    await execute("start_tv_agent", { prompt: "Play Netflix" });
    return "On it.";
  });
  fixture.client.receive({ type: "user_text", text: "Play Netflix" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  const callbacks = fixture.getTvCallbacks();
  cleanup(fixture);
  fixture.azure.sent = [];
  fixture.client.sent = [];
  callbacks.onComplete("Late result");
  assert.deepEqual(fixture.azure.sent, []);
  assert.deepEqual(fixture.client.sent, []);
});

test("muted sessions stay open while live output is still streaming", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = proxyFixture();
  fixture.azure.receive({ type: "session.output_audio.delta", delta: "audio" });
  fixture.client.receive({ type: "input_end" });
  // Continue output past the backend's five-second idle-close deadline.
  for (let elapsed = 0; elapsed < 7000; elapsed += 1000) {
    t.mock.timers.tick(1000);
    fixture.azure.receive({ type: "session.output_audio.delta", delta: "more audio" });
  }
  assert.ok(!fixture.azure.sent.some((event) => event.type === "session.close"));
  t.mock.timers.tick(2500);
  assert.ok(fixture.client.sent.some((event) => event.type === "response_done"));
  t.mock.timers.tick(5000);
  assert.equal(fixture.azure.sent.at(-1)?.type, "session.close");
  cleanup(fixture);
});

test("endless silent audio cannot keep a finished reply or a muted session open", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = proxyFixture();
  const { client, azure } = fixture;
  const packet = (peak: number) => {
    const pcm = Buffer.alloc(4800);
    pcm.writeInt16LE(peak, 100);
    azure.receive({ type: "session.output_audio.delta", delta: pcm.toString("base64") });
    t.mock.timers.tick(100);
  };
  const count = (type: string) => client.sent.filter((event) => event.type === type).length;
  for (let i = 0; i < 20; i++) packet(-106);
  assert.equal(client.sent.length, 0);
  packet(-5000);
  for (let i = 0; i < 5; i++) packet(37);
  packet(5000);
  assert.equal(count("audio_delta"), 10); // Three leading packets, then the reply.
  assert.equal(count("response_done"), 0);
  client.receive({ type: "input_end" });
  for (let i = 0; i < 80; i++) packet(37);
  assert.equal(count("response_done"), 1);
  assert.equal(client.sent.at(-1)?.type, "response_done");
  assert.equal(azure.sent.at(-1)?.type, "session.close");
  cleanup(fixture);
});

test("a soft onset is replayed in order when speech or a transcript starts the reply", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const quiet = (id: number) => { const pcm = Buffer.alloc(8); pcm.writeInt16LE(id, 0); return pcm.toString("base64"); };
  const loud = quiet(5000);
  const speech = { type: "session.output_audio.delta", delta: loud };
  for (const start of [[speech], [{ type: "session.output_transcript.delta", delta: "Hi" }, speech]]) {
    const fixture = proxyFixture();
    for (let id = 1; id <= 6; id++) fixture.azure.receive({ type: "session.output_audio.delta", delta: quiet(id) });
    t.mock.timers.tick(300);
    assert.equal(fixture.client.sent.length, 0);
    for (const event of start) fixture.azure.receive(event);
    const audio = fixture.client.sent.filter((event) => event.type === "audio_delta").map((event) => event.audio);
    assert.deepEqual(audio, [quiet(4), quiet(5), quiet(6), loud]);
    cleanup(fixture);
  }
});

test("a two-second pause inside a reply does not finish it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = proxyFixture();
  const packet = (peak: number) => {
    const pcm = Buffer.alloc(8);
    pcm.writeInt16LE(peak, 0);
    fixture.azure.receive({ type: "session.output_audio.delta", delta: pcm.toString("base64") });
    t.mock.timers.tick(100);
  };
  const done = () => fixture.client.sent.filter((event) => event.type === "response_done").length;
  packet(5000);
  for (let i = 0; i < 20; i++) packet(0);
  packet(5000);
  // Past the first packet's deadline, so this fails unless speech reset it.
  for (let i = 0; i < 20; i++) packet(0);
  assert.equal(done(), 0);
  for (let i = 0; i < 10; i++) packet(0);
  assert.equal(done(), 1);
  cleanup(fixture);
});

test("stale quiet packets are not replayed when a later reply starts", (t) => {
  const pcm = (peak: number) => { const data = Buffer.alloc(8); data.writeInt16LE(peak, 0); return data.toString("base64"); };
  const audio = (peak: number, start_ms?: number) => ({ type: "session.output_audio.delta", delta: pcm(peak), start_ms });
  const transcript = { type: "session.output_transcript.delta", delta: "Hi" };
  const cases = [
    // Contiguous timestamps replay; a jump drops only what came before it.
    { quiet: [audio(1, 100), audio(2, 200)], wait: 100, start: [audio(5000, 300)], expected: [1, 2, 5000] },
    { quiet: [audio(1, 100), audio(2, 8000)], wait: 100, start: [audio(5000, 8100)], expected: [2, 5000] },
    { quiet: [audio(1, 100), audio(2, 8000)], wait: 100, start: [transcript, audio(5000, 8100)], expected: [2, 5000] },
    // A transcript can come first, before the gap to the first word is known.
    { quiet: [audio(1, 100), audio(2, 200)], wait: 100, start: [transcript, audio(5000, 5000)], expected: [5000] },
    { quiet: [audio(1, 100), audio(2, 200)], wait: 100, start: [transcript, audio(3, 300), audio(5000, 5000)], expected: [5000] },
    { quiet: [audio(1, 100), audio(2, 200)], wait: 100, start: [transcript, audio(3, 300), audio(5000, 400), audio(4, 500)], expected: [1, 2, 3, 5000, 4] },
    // Without timestamps, arrival age decides.
    { quiet: [audio(1), audio(2)], wait: 5000, start: [audio(5000)], expected: [5000] },
    { quiet: [audio(1), audio(2)], wait: 5000, start: [transcript, audio(5000)], expected: [5000] },
  ];
  for (const { quiet, wait, start, expected } of cases) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const fixture = proxyFixture();
    for (const event of quiet) fixture.azure.receive(event);
    t.mock.timers.tick(wait);
    for (const event of start) fixture.azure.receive(event);
    const sent = fixture.client.sent.filter((event) => event.type === "audio_delta").map((event) => event.audio);
    assert.deepEqual(sent, expected.map(pcm));
    cleanup(fixture);
  }
});

test("duplicate delegations for one utterance are marked quiet", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = proxyFixture();
  fixture.azure.receive({ type: "session.input_transcript.delta", delta: "Turn on the lights" });
  for (const id of ["d1", "d2"]) fixture.azure.receive({ type: "session.delegation.created", delegation: { id, target: "client" } });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fixture.client.sent.filter((event) => event.type === "assistant_work_finished"), [
    { type: "assistant_work_finished", delegationId: "d1", quiet: false },
    { type: "assistant_work_finished", delegationId: "d2", quiet: true },
  ]);
  cleanup(fixture);
});

test("a job result queued just before the idle close gets time to be spoken", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = proxyFixture(async (_request, _instructions, _tools, execute) => {
    await execute("start_tv_agent", { prompt: "Open Netflix" });
    return "On it.";
  });
  const { client, azure } = fixture;
  const closed = () => azure.sent.some((event) => event.type === "session.close");
  client.receive({ type: "user_text", text: "Open Netflix" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  client.receive({ type: "input_end" });
  t.mock.timers.tick(4900);
  assert.equal(closed(), false);
  fixture.getTvCallbacks().onComplete("Netflix is open");
  assert.equal(azure.sent.at(-1)?.type, "session.commentary.append");
  t.mock.timers.tick(4900);
  assert.equal(closed(), false);
  t.mock.timers.tick(100);
  assert.equal(closed(), true);
  cleanup(fixture);
});

test("a paused job does not hide another running job from the idle close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runs: Message = { tv: { id: "tv-job", status: "paused" }, home_assistant: { id: "ha-job", status: "running" } };
  let job: Message = {};
  const fixture = proxyFixture(async (_request, _instructions, _tools, execute) => {
    await execute("execute_home_assistant_command", { command: "Turn on the lamp" });
    await execute("start_tv_agent", { prompt: "Open Netflix" });
    return "On it.";
  }, {
    getActiveRun: (domain = "tv") => runs[domain], // The newest run is the paused TV job.
    startActiveRun: (options: Message) => { job = options; return { jobId: "ha-job" }; },
  });
  const { client, azure } = fixture;
  const closed = () => azure.sent.some((event) => event.type === "session.close");
  client.receive({ type: "user_text", text: "Turn on the lamp and open Netflix" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  client.receive({ type: "input_end" });
  for (let i = 0; i < 4; i++) t.mock.timers.tick(5000);
  assert.equal(closed(), false);
  runs.home_assistant = undefined;
  job.onComplete({ message: "The lamp is on" }, { id: "ha-job", prompt: "Turn on the lamp" });
  assert.equal(azure.sent.at(-1)?.type, "session.commentary.append");
  t.mock.timers.tick(4900);
  assert.equal(closed(), false);
  // The paused job alone does not hold the session.
  t.mock.timers.tick(100);
  assert.equal(closed(), true);
  cleanup(fixture);
});

test("a job resumed after its session closed reports to the session that resumed it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const run: Message = { id: "tv-job", domain: "tv", status: "paused" };
  const fixture = proxyFixture(async (request, _instructions, _tools, execute) => {
    if (request.command === "continue") await execute("control_active_run", { action: "continue" });
    else await execute("start_tv_agent", { prompt: "Open Netflix" });
    return "On it.";
  }, {
    getActiveRun: () => run,
    resumeActiveRun: () => { run.status = "running"; return run; },
  });
  const say = async (session: ReturnType<typeof fixture.connect>, text: string) => {
    session.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
    session.client.receive({ type: "input_end" });
  };
  await say(fixture, "Open Netflix");
  t.mock.timers.tick(5000);
  assert.equal(fixture.azure.sent.at(-1)?.type, "session.close");
  fixture.azure.emit("close");
  const next = fixture.connect();
  await say(next, "continue");
  fixture.client.sent = [];
  fixture.azure.sent = [];
  fixture.getTvCallbacks().onComplete("Netflix is open");
  assert.deepEqual(next.client.sent.at(-1), { type: "async_job_finished", domain: "tv", status: "completed" });
  assert.equal(next.azure.sent.at(-1)?.type, "session.commentary.append");
  assert.match(next.azure.sent.at(-1)?.content, /Done/);
  assert.deepEqual([...fixture.client.sent, ...fixture.azure.sent], []);
  next.client.emit("close");
  next.azure.emit("close");
});

test("resuming a job started by a Shortcut does not promise its result to the browser", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const run: Message = { id: "shortcut-job", domain: "tv", status: "paused" };
  const fixture = proxyFixture(async (_request, _instructions, _tools, execute) => {
    await execute("control_active_run", { action: "continue" });
    return "On it.";
  }, {
    getActiveRun: () => run,
    resumeActiveRun: () => { run.status = "running"; return run; },
  });
  const { client, azure } = fixture;
  client.receive({ type: "user_text", text: "continue" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(run.status, "running");
  assert.ok(!client.sent.some((event) => event.type === "async_job_started"));
  client.receive({ type: "input_end" });
  t.mock.timers.tick(5000);
  assert.equal(azure.sent.at(-1)?.type, "session.close");
  cleanup(fixture);
});

test("a Shortcut job that replaces a voice job does not hold the muted session open", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let run: Message = { id: "tv-job", domain: "tv", status: "running" };
  const fixture = proxyFixture(async (_request, _instructions, _tools, execute) => {
    await execute("start_tv_agent", { prompt: "Open Netflix" });
    return "On it.";
  }, { getActiveRun: () => run });
  const { client, azure } = fixture;
  const closed = () => azure.sent.some((event) => event.type === "session.close");
  client.receive({ type: "user_text", text: "Open Netflix" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  client.receive({ type: "input_end" });
  for (let i = 0; i < 3; i++) t.mock.timers.tick(5000);
  assert.equal(closed(), false);
  assert.equal(client.sent.filter((event) => event.type === "async_job_running").length, 3);
  run = { id: "shortcut-job", domain: "tv", status: "running" };
  fixture.getTvCallbacks().onCancelled();
  assert.deepEqual(client.sent.at(-1), { type: "async_job_dropped", domain: "tv", jobId: "tv-job" });
  t.mock.timers.tick(5000);
  assert.equal(closed(), true);
  cleanup(fixture);
});

test("a voice job replaced by another voice job does not drop its replacement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let first: Message = {};
  let fixture!: ReturnType<typeof proxyFixture>;
  fixture = proxyFixture(async (_request, _instructions, _tools, execute) => {
    await execute("start_tv_agent", { prompt: "Open Netflix" });
    first = fixture.getTvCallbacks();
    await execute("start_tv_agent", { prompt: "Open YouTube" });
    return "On it.";
  });
  fixture.client.receive({ type: "user_text", text: "Open Netflix, no, YouTube" });
  t.mock.timers.tick(800);
  await new Promise((resolve) => setImmediate(resolve));
  first.onCancelled();
  assert.ok(!fixture.client.sent.some((event) => event.type === "async_job_dropped"));
  cleanup(fixture);
});

test("a resumed job finishing keeps another job's signals on the current browser", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runs: Message = { tv: { id: "tv-job", domain: "tv", status: "paused" } };
  let inOriginalScope!: (callback: () => void) => void;
  const fixture = proxyFixture(async (request, _instructions, _tools, execute) => {
    if (request.command === "Open Netflix") {
      await execute("start_tv_agent", { prompt: "Open Netflix" });
      inOriginalScope = AsyncLocalStorage.snapshot();
    } else {
      await execute("control_active_run", { action: "continue" });
      await execute("execute_home_assistant_command", { command: "Turn on the lamp" });
    }
    return "On it.";
  }, {
    getActiveRun: (domain = "tv") => runs[domain],
    resumeActiveRun: () => { runs.tv.status = "running"; return runs.tv; },
    startActiveRun: () => { runs.home_assistant = { id: "ha-job", status: "running" }; return { jobId: "ha-job" }; },
  });
  const say = async (session: ReturnType<typeof fixture.connect>, text: string) => {
    session.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
    session.client.receive({ type: "input_end" });
  };
  await say(fixture, "Open Netflix");
  t.mock.timers.tick(5000);
  fixture.azure.emit("close");
  const next = fixture.connect();
  await say(next, "Continue, and turn on the lamp");
  inOriginalScope(() => fixture.getTvCallbacks().onComplete("Netflix is open"));
  runs.tv = undefined;
  next.client.sent = [];
  // A real timer keeps the scope it was set in; a mock timer uses the ticker's.
  inOriginalScope(() => { t.mock.timers.tick(5000); t.mock.timers.tick(5000); });
  assert.deepEqual(next.client.sent, [{ type: "async_job_running" }, { type: "async_job_running" }]);
  next.client.emit("close");
  next.azure.emit("close");
});

test("a wake pause and its follow-up apply to the job named, not the newest run", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runs: Message = {};
  const resumed: string[] = [];
  const instructions: string[] = [];
  const fixture = proxyFixture(async (request, prompt, _tools, execute) => {
    instructions.push(prompt);
    if (request.command === "continue") await execute("control_active_run", { action: "continue" });
    else if (request.command.startsWith("Turn on")) {
      await execute("execute_home_assistant_command", { command: "Turn on the lamp" });
      await execute("start_tv_agent", { prompt: "Open Netflix" });
      runs.tv = { id: "tv-job", domain: "tv", prompt: "Open Netflix", status: "paused" };
    }
    return "On it.";
  }, {
    getActiveRun: (domain = "tv") => runs[domain], // The newest run is the paused TV job.
    startActiveRun: () => { runs.home_assistant = { id: "ha-job", domain: "home_assistant", prompt: "Turn on the lamp", status: "running" }; return { jobId: "ha-job" }; },
    pauseActiveRun: (domain = "tv") => { runs[domain].status = "paused"; return runs[domain]; },
    resumeActiveRun: (domain = "tv") => { resumed.push(domain); runs[domain].status = "running"; return runs[domain]; },
  });
  const { client } = fixture;
  const say = async (text: string) => {
    client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const paused = () => client.sent.filter((event) => event.type === "agent_run_paused");
  await say("Turn on the lamp and open Netflix");
  client.receive({ type: "pause_active_agent", domain: "home_assistant", jobId: "other-job" });
  client.receive({ type: "pause_active_agent", domain: "tv", jobId: "tv-job" }); // Already paused.
  assert.deepEqual(paused(), []);
  client.receive({ type: "pause_active_agent", domain: "home_assistant", jobId: "ha-job" });
  assert.deepEqual(paused(), [{ type: "agent_run_paused", domain: "home_assistant", jobId: "ha-job" }]);
  await say("continue");
  assert.match(instructions[1], /job ha-job is PAUSED/);
  assert.deepEqual(resumed, ["home_assistant"]);
  assert.equal(runs.tv.status, "paused");
  // Once resumed and finished, it is no longer what a later request is about.
  runs.home_assistant = undefined;
  await say("What time is it?");
  assert.doesNotMatch(instructions[2], /no longer active/);
  cleanup(fixture);
});

test("a session cannot pause a job that reports elsewhere", () => {
  const run = { id: "shortcut-job", domain: "tv", status: "running" };
  const fixture = proxyFixture(undefined, { getActiveRun: () => run, pauseActiveRun: () => { run.status = "paused"; return run; } });
  fixture.client.receive({ type: "pause_active_agent", domain: "tv", jobId: "shortcut-job" });
  assert.equal(run.status, "running");
  cleanup(fixture);
});

for (const tool of ["control_active_run", "control_tv_agent"]) for (const action of ["stop", "continue", "change"]) {
  test(`${tool} ${action} leaves a job alone if it replaced the intended one mid-request`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let run: Message = { id: "voice-job", domain: "tv", status: "paused" };
    const touched: string[] = [];
    const touch = () => { touched.push(run.id); return run; };
    const results: Message[] = [];
    const fixture = proxyFixture(async (_request, _instructions, _tools, execute) => {
      run = { id: "shortcut-job", domain: "tv", status: "paused" };
      results.push(JSON.parse(await execute(tool, { action, prompt: "Open YouTube" })));
      return "It changed.";
    }, { getActiveRun: () => run, cancelActiveRun: touch, resumeActiveRun: touch });
    fixture.client.receive({ type: "user_text", text: action });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(results.length, 1);
    assert.equal(results[0].success, false);
    assert.match(results[0].message, /no longer active/);
    assert.deepEqual(touched, []);
    assert.ok(!fixture.client.sent.some((event) => event.type.startsWith("async_job")));
    cleanup(fixture);
  });
}

test("stopping still works for the intended job and for one the same request started", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let run: Message | null = { id: "voice-job", domain: "tv", status: "running" };
  const stopped: string[] = [];
  const fixture = proxyFixture(async (request, _instructions, _tools, execute) => {
    if (request.command === "start and stop") {
      await execute("start_tv_agent", { prompt: "Open Netflix" });
      run = { id: "tv-job", domain: "tv", status: "running" };
    }
    await execute("control_active_run", { action: "stop" });
    return "Done.";
  }, { getActiveRun: () => run, cancelActiveRun: () => { const old = run!; stopped.push(old.id); run = null; return old; } });
  for (const text of ["stop", "start and stop"]) {
    fixture.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(stopped, ["voice-job", "tv-job"]);
  cleanup(fixture);
});

test("a follow-up leaves alone a job that replaced the paused one before it began", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let run: Message | null = null;
  const stopped: string[] = [];
  const results: Message[] = [];
  const instructions: string[] = [];
  const fixture = proxyFixture(async (request, prompt, _tools, execute) => {
    instructions.push(prompt);
    if (request.command === "Open Netflix") await execute("start_tv_agent", { prompt: "Open Netflix" });
    else for (const tool of request.command === "stop" ? ["control_active_run", "control_tv_agent"] : ["control_active_run"]) {
      results.push(JSON.parse(await execute(tool, { action: "stop" })));
    }
    return "Done.";
  }, {
    getActiveRun: () => run,
    pauseActiveRun: () => { run!.status = "paused"; return { ...run }; },
    cancelActiveRun: () => { const old = run!; stopped.push(old.id); run = null; return old; },
  });
  const say = async (text: string) => {
    fixture.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await say("Open Netflix");
  run = { id: "tv-job", domain: "tv", status: "running" };
  fixture.client.receive({ type: "pause_active_agent", domain: "tv", jobId: "tv-job" });
  assert.equal(run.status, "paused");
  run = { id: "shortcut-job", domain: "tv", status: "running" };
  await say("stop");
  assert.deepEqual(results.map(({ success }) => success), [false, false]);
  assert.match(instructions[1], /paused is no longer active/);
  assert.deepEqual(stopped, []);
  // A later request can still name the job that is running now.
  await say("stop the TV");
  assert.deepEqual(stopped, ["shortcut-job"]);
  cleanup(fixture);
});

test("a redirect leaves alone a job that appeared in the destination mid-request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runs: Message = { home_assistant: { id: "ha-job", domain: "home_assistant", status: "paused" } };
  const cancelled: string[] = [];
  const results: Message[] = [];
  const fixture = proxyFixture(async (request, _instructions, _tools, execute) => {
    if (request.command === "redirect") runs.tv = { id: "shortcut-job", domain: "tv", status: "running" };
    results.push(JSON.parse(await execute("control_active_run", { action: "change", domain: "tv", prompt: "Open Netflix" })));
    return "Done.";
  }, {
    getActiveRun: (domain = "home_assistant") => runs[domain],
    cancelActiveRun: (domain: string) => { cancelled.push(runs[domain].id); return runs[domain]; },
  });
  for (const text of ["redirect", "again"]) {
    fixture.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
    if (text === "redirect") assert.deepEqual([results[0].success, cancelled, fixture.getTvCallbacks()], [false, [], {}]);
    if (text === "redirect") {
      assert.match(results[0].message, /original Home Assistant action job is unchanged/);
      assert.doesNotMatch(results[0].message, /no longer active/);
    }
  }
  // The second request began with that job in place, so it may replace it.
  assert.equal(results[1].success, true);
  assert.deepEqual(cancelled, ["ha-job"]);
  cleanup(fixture);
});

test("an unrelated voice job does not take over the follow-up to a paused one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runs: Message = {};
  const stopped: string[] = [];
  const fixture = proxyFixture(async (request, _instructions, _tools, execute) => {
    if (request.command === "Open Netflix") await execute("start_tv_agent", { prompt: "Open Netflix" });
    else if (request.command === "Turn on the lamp") await execute("execute_home_assistant_command", { command: "Turn on the lamp" });
    else await execute("control_active_run", { action: "stop" });
    return "Done.";
  }, {
    getActiveRun: (domain?: string) => domain ? runs[domain] : runs.home_assistant ?? runs.tv, // Newest first.
    startActiveRun: () => { runs.home_assistant = { id: "ha-job", domain: "home_assistant", status: "running" }; return { jobId: "ha-job" }; },
    pauseActiveRun: (domain: string) => { runs[domain].status = "paused"; return runs[domain]; },
    cancelActiveRun: (domain: string) => { stopped.push(runs[domain].id); return runs[domain]; },
  });
  const say = async (text: string) => {
    fixture.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await say("Open Netflix");
  runs.tv = { id: "tv-job", domain: "tv", status: "running" };
  fixture.client.receive({ type: "pause_active_agent", domain: "tv", jobId: "tv-job" });
  await say("Turn on the lamp");
  await say("stop");
  assert.deepEqual(stopped, ["tv-job"]);
  cleanup(fixture);
});

test("after a paused job is redirected to another domain, stop applies to its replacement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runs: Message = {};
  const stopped: string[] = [];
  const results: string[] = [];
  const fixture = proxyFixture(async (request, _instructions, _tools, execute) => {
    if (request.command === "Open Netflix") await execute("start_tv_agent", { prompt: "Open Netflix" });
    else if (request.command === "stop") await execute("control_active_run", { action: "stop" });
    else results.push(await execute("control_active_run", { action: "change", domain: "home_assistant", prompt: request.command }));
    return "Done.";
  }, {
    getActiveRun: (domain?: string) => domain ? runs[domain] : runs.home_assistant ?? runs.tv,
    startActiveRun: (job: Message) => {
      const run = {
        id: "ha-job", domain: "home_assistant", prompt: job.prompt, status: "running",
        activate: () => { runs.home_assistant = run; return true; },
      };
      job.execute(run).then((value: unknown) => job.onComplete(value, run));
      return { jobId: run.id };
    },
    pauseActiveRun: (domain: string) => { runs[domain].status = "paused"; return runs[domain]; },
    cancelActiveRun: (domain: string) => { const old = runs[domain]; stopped.push(old.id); runs[domain] = undefined; return old; },
  }, {
    executeHomeAssistantCapability: async (prompt: string, { authorize }: Message) => {
      const protectedAction = prompt === "Unlock the front door";
      const message = await authorize([{
        key: prompt, description: prompt.toLowerCase(), needsConfirmation: protectedAction,
      }]);
      return { success: !message, message: message || "Home Assistant accepted the request." };
    },
  });
  const say = async (text: string) => {
    fixture.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await say("Open Netflix");
  runs.tv = { id: "tv-job", domain: "tv", status: "running" };
  fixture.client.receive({ type: "pause_active_agent", domain: "tv", jobId: "tv-job" });
  await say("Unlock the front door");
  assert.match(results[0], /confirmation_required/);
  assert.deepEqual(stopped, []);
  await say("Turn on the lamp");
  await say("stop");
  assert.deepEqual(stopped, ["tv-job", "ha-job"]);
  cleanup(fixture);
});

test("a protected replacement keeps the original paused until the exact plan is approved", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const manager = requireModule("../src/activeRunManager") as typeof import("../src/activeRunManager");
  const original = manager.startActiveRun({
    domain: "home_assistant",
    prompt: "Turn on the lamp",
    execute: ({ abortSignal }) => new Promise((_resolve, reject) => {
      abortSignal.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
    }),
  });
  manager.pauseActiveRun("home_assistant");
  const executed: string[] = [];
  const results: string[] = [];
  const replacementPrompt = "Run the evening routine";
  const unlock = { key: "lock/unlock lock.entry", description: 'unlock "Front Door"', needsConfirmation: true };
  let action = unlock;
  const fixture = proxyFixture(async (request, _instructions, _tools, execute) => {
    results.push(await execute("control_active_run", {
      action: "change", domain: "scene_routine", prompt: replacementPrompt,
      confirmed: request.command !== replacementPrompt,
    }));
    return results.at(-1)!;
  }, manager, {
    executeSceneRoutineCapability: async (_prompt: string, { authorize }: Message) => {
      const message = await authorize([action]);
      if (message) return { success: false, message };
      executed.push(action.key);
      return { success: true, message: "Home Assistant accepted the request." };
    },
  });
  t.after(() => {
    manager.cancelActiveRun("home_assistant");
    manager.cancelActiveRun("scene_routine");
    cleanup(fixture);
  });
  fixture.client.receive({ type: "input_start" });
  const say = async (text: string) => {
    fixture.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
    return results.at(-1)!;
  };
  const assertOriginalPaused = () => {
    assert.equal(manager.getActiveRun("home_assistant")?.id, original.jobId);
    assert.equal(manager.getActiveRun("home_assistant")?.status, "paused");
    assert.equal(manager.getActiveRun("scene_routine"), null);
    assert.deepEqual(executed, []);
  };

  assert.match(await say(replacementPrompt), /confirmation_required:.*unlock "Front Door"/);
  assertOriginalPaused();
  assert.match(await say("Yes, unlock only the back door"), /confirmation_required/);
  assertOriginalPaused();

  action = { key: "light/turn_off light.den", description: "turn off the den light", needsConfirmation: false };
  assert.match(await say("Yes, please don't"), /confirmation_required:.*turn off the den light/);
  assertOriginalPaused();
  action = unlock;
  assert.match(await say("Yes, please"), /confirmation_required:.*unlock "Front Door"/);
  assertOriginalPaused();
  assert.equal(JSON.parse(await say("Yes, unlock only the front door")).success, true);
  assert.equal(manager.getActiveRun("home_assistant"), null);
  assert.deepEqual(executed, [action.key]);
});

for (const replaced of [true, false]) test(`follow-ups to a paused TV job that is gone ${replaced ? "never touch its replacement" : "cancel nothing"}`, async (t) => {
  for (const tool of ["control_active_run", "control_tv_agent"]) for (const action of ["stop", "continue", "change"]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let run: Message | null = null;
    let result: Message = {};
    const touched: string[] = [];
    const touch = () => { touched.push(run!.id); return run; };
    const fixture = proxyFixture(async (request, _instructions, _tools, execute) => {
      if (request.command === "Open Netflix") await execute("start_tv_agent", { prompt: "Open Netflix" });
      else result = JSON.parse(await execute(tool, { action, prompt: "Open YouTube" }));
      return "Done.";
    }, {
      getActiveRun: (domain = "tv") => domain === "tv" ? run : null,
      pauseActiveRun: () => { run!.status = "paused"; return { ...run }; },
      cancelActiveRun: touch, resumeActiveRun: touch,
    });
    const say = async (text: string) => {
      fixture.client.receive({ type: "user_text", text });
      t.mock.timers.tick(800);
      await new Promise((resolve) => setImmediate(resolve));
    };
    await say("Open Netflix");
    const original = fixture.getTvCallbacks();
    run = { id: "tv-job", domain: "tv", status: "running" };
    fixture.client.receive({ type: "pause_active_agent", domain: "tv", jobId: "tv-job" });
    run = replaced ? { id: "shortcut-job", domain: "tv", status: "paused" } : null;
    await say("follow up");
    // With no TV job left, an explicit TV change is simply a new TV request.
    const startsNew = !replaced && tool === "control_tv_agent" && action === "change";
    assert.equal(result.success, startsNew, `${tool} ${action}`);
    assert.equal(fixture.getTvCallbacks() !== original, startsNew, `${tool} ${action}`);
    assert.deepEqual(touched, []);
    cleanup(fixture);
  }
});

/** Speak a request in one session and return the instructions its reasoning received. */
function outcomeFixture(t: any) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const instructions: string[] = [];
  let next: ((execute: (name: string, args: Message) => Promise<string>) => Promise<unknown>) | undefined;
  let ha: Message = {};
  const fixture = proxyFixture(async (_request, runtime, _tools, execute) => {
    instructions.push(runtime);
    await next?.(execute);
    return "On it.";
  }, { startActiveRun: (options: Message) => { ha = options; return { jobId: "ha-job" }; } });
  const ask = async (session: { client: any }, text: string, action?: typeof next) => {
    next = action;
    session.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    await new Promise((resolve) => setImmediate(resolve));
    return instructions.at(-1)!;
  };
  const identify = (session: { client: any }, conversationId: string) =>
    session.client.receive({ type: "conversation_history", history: [], sentAt: Date.now(), conversationId });
  return { fixture, ask, identify, getHa: () => ha, asked: () => instructions.length };
}
const startTv = (execute: (name: string, args: Message) => Promise<string>) => execute("start_tv_agent", { prompt: "Open Netflix" });

test("a failed job's reason reaches a follow-up after a reconnect, but not another browser", async (t) => {
  const { fixture, ask, identify } = outcomeFixture(t);
  identify(fixture, "browser-a");
  assert.doesNotMatch(await ask(fixture, "Open Netflix", startTv), /recently ended/);
  cleanup(fixture);
  fixture.getTvCallbacks().onError("The TV is unreachable");

  const other = fixture.connect();
  identify(other, "browser-b");
  assert.doesNotMatch(await ask(other, "Did that work?"), /recently ended|unreachable/);
  const anonymous = fixture.connect();
  assert.doesNotMatch(await ask(anonymous, "Did that work?"), /recently ended|unreachable/);

  const back = fixture.connect();
  t.after(() => { back.client.emit("close"); back.azure.emit("close"); });
  identify(back, "browser-a");
  const context = await ask(back, "Did that work?");
  assert.match(context, /"request":"Open Netflix","status":"failed","result":"The TV is unreachable"/);
  assert.match(context, /never run a job again because it is listed here/);
});

test("a success keeps its unverified result for follow-ups until the history window ends", async (t) => {
  const { fixture, ask, identify, getHa, asked } = outcomeFixture(t);
  identify(fixture, "browser-a");
  await ask(fixture, "Turn on the lamp", (execute) => execute("execute_home_assistant_command", { command: "Turn on the lamp" }));
  getHa().onComplete({ message: "Home Assistant accepted 1 requests; device effects have not been verified." }, { id: "ha-job", prompt: "Turn on the lamp" });
  assert.match(fixture.azure.sent.at(-1)!.content, /Done/);
  assert.match(await ask(fixture, "What happened?"), /"status":"completed","result":"Home Assistant accepted 1 requests; device effects have not been verified\."/);
  cleanup(fixture);
  t.mock.timers.tick(5 * 60_000);
  const later = fixture.connect();
  t.after(() => { later.client.emit("close"); later.azure.emit("close"); });
  identify(later, "browser-a");
  assert.equal(await ask(later, "What happened now?").then((text) => /recently ended/.test(text)), false);
  assert.equal(asked(), 3, "the expired follow-up was actually processed");
});

test("cancelled jobs are reported and only the latest five outcomes are kept", async (t) => {
  const { fixture, ask } = outcomeFixture(t);
  t.after(() => cleanup(fixture));
  for (let i = 0; i < 6; i++) {
    await ask(fixture, `Open app ${i}`, (execute) => execute("start_tv_agent", { prompt: `Open app ${i}` }));
    if (i < 5) fixture.getTvCallbacks().onComplete("Opened");
    else fixture.getTvCallbacks().onCancelled();
  }
  const context = await ask(fixture, "What happened?");
  assert.doesNotMatch(context, /Open app 0/);
  assert.match(context, /Open app 1/);
  assert.match(context, /"request":"Open app 5","status":"cancelled"/);
});

test("a spoken scene phrase reaches the SceneRoutineAgent and asks before protected actions", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const executed: string[] = [];
  let script = "script.good_night";
  let runtime = "";
  let calls: Array<[string, Message]> = [];
  const capability = async (prompt: string, { authorize }: Message) => {
    const refusal = await authorize([{ key: script, description: `run the script "${script}"`, needsConfirmation: script !== "scene.movie" }]);
    if (refusal) return { success: false, message: refusal };
    executed.push(`${prompt}:${script}`);
    return { success: true, message: `Home Assistant accepted ${script}` };
  };
  const domains: string[] = [];
  const fixture = proxyFixture(async (_request, instructions, tools, execute) => {
    runtime = instructions;
    assert.ok(tools.some((tool: Message) => tool.name === "run_scene_routine_agent"));
    for (const [name, args] of calls) {
      await execute(name, args);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return "On it.";
  }, {
    startActiveRun: (job: Message) => {
      const run = { id: "job", prompt: job.prompt };
      domains.push(job.domain);
      job.execute(run).then((result: unknown) => job.onComplete(result, run), (error: Error) => job.onError(error.message, run));
      return { jobId: "job" };
    },
  }, { executeSceneRoutineCapability: capability, executeHomeAssistantCapability: capability });
  t.after(() => cleanup(fixture));
  fixture.client.receive({ type: "input_start" }); // Keep the session open while time advances.
  const say = async (text: string, ...next: Array<[string, Message]>) => {
    calls = next;
    fixture.azure.sent = [];
    fixture.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
    return fixture.azure.sent.filter((event) => event.type === "session.commentary.append").map((event) => event.content).join("");
  };
  const scene = (confirmed?: boolean): [string, Message] => ["run_scene_routine_agent", { prompt: "good night", confirmed }];
  const direct = (confirmed?: boolean): [string, Message] => ["execute_home_assistant_command", { command: "good night", confirmed }];

  for (const call of [scene, direct]) {
    executed.length = 0;
    script = "script.good_night";
    fixture.client.receive({ type: "conversation_history", history: [], conversationId: "browser" });
    // A confirmed flag cannot stand in for a user answer.
    assert.match(await say("good night", call(true), call(true)), /Please confirm: should I run the script/);
    await say("maybe", call(true));
    assert.deepEqual(executed, []);
    // An actual yes covers only the exact plan the user was asked about.
    script = "script.other";
    await say("yes", call(true));
    assert.deepEqual(executed, []);
    // An expired approval is asked again.
    t.mock.timers.tick(120_000);
    assert.match(await say("yes", call(true)), /Please confirm/);
    assert.deepEqual(executed, []);
    fixture.client.receive({ type: "conversation_history", history: [], conversationId: "another-browser" });
    await say("yes", call(true));
    assert.deepEqual(executed, [], "another conversation cannot answer the question");
    fixture.client.receive({ type: "conversation_history", history: [], conversationId: "browser" });
    await say("good night", call());
    await say("Yes, please", call(true), call(true));
    assert.match(runtime, /"status":"failed","result":"This needs confirmation.*Please confirm/);
    assert.deepEqual(executed, ["good night:script.other"], "one answer authorizes a single run");
  }
  assert.ok(domains.includes("scene_routine") && domains.includes("home_assistant"));

  script = "scene.movie";
  const spoken = await say("movie time", scene());
  assert.match(spoken, /Home Assistant accepted scene\.movie/);
  assert.doesNotMatch(spoken, /exactly "Done/);
});

test("a voice answer cannot approve an identical question asked after the turn started", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reviewOlderJob = Promise.withResolvers<void>();
  const olderJobAsked = Promise.withResolvers<void>();
  let attempts = 0;
  let requestsSent = 0;
  let affirmativeTurns = 0;
  const prompt = "Good night";
  const fixture = proxyFixture(async (request, _instructions, _tools, execute) => {
    const confirmed = request.command === "Yes";
    if (confirmed && ++affirmativeTurns === 1) {
      reviewOlderJob.resolve();
      await olderJobAsked.promise;
    }
    return execute("execute_home_assistant_command", { command: prompt, confirmed });
  }, {
    startActiveRun: (job: Message) => {
      const run = { id: `job-${attempts}`, prompt: job.prompt };
      job.execute(run).then((result: unknown) => job.onComplete(result, run), (error: Error) => job.onError(error.message, run));
      return { jobId: run.id };
    },
  }, {
    executeHomeAssistantCapability: async (_prompt: string, { authorize }: Message) => {
      const first = ++attempts === 1;
      if (first) await reviewOlderJob.promise;
      const refusal = await authorize([{ key: "script.good_night", description: "run the Good Night script", needsConfirmation: true }]);
      if (first) olderJobAsked.resolve();
      if (refusal) return { success: false, message: refusal };
      requestsSent++;
      return { success: true, message: "Home Assistant accepted the request." };
    },
  });
  t.after(() => {
    reviewOlderJob.resolve();
    cleanup(fixture);
  });
  fixture.client.receive({ type: "input_start" });
  const say = async (text: string) => {
    fixture.client.receive({ type: "user_text", text });
    t.mock.timers.tick(800);
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  await say(prompt);
  assert.equal(attempts, 1);
  await say("Yes");
  assert.equal(attempts, 2);
  assert.equal(requestsSent, 0);
  assert.ok(fixture.azure.sent.some((event) => /Please confirm: should I run the Good Night script/.test(event.content)));
  await say("Yes");
  assert.equal(attempts, 3);
  assert.equal(requestsSent, 1);
});
