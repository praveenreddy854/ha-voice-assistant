import { MODEL_CATALOG } from "../src/modelCatalog";
import { formatModelSettingsIdentity } from "../src/modelSettings";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import test from "node:test";
import { buildRealtimeInstructions, buildRealtimeTurnInstructions, needsActionConfirmation, REALTIME_TOOLS } from "../src/realtimeAgent";
import { buildLiveVoiceSystemPrompt, LIVE_VOICE_MAX_ITERATIONS, liveVoiceToolDefinitions } from "../src/liveVoiceContract";
import { createRealtimeAdapter, createRealtimeAdapterWithLoop } from "../src/evals/realtime/adapter";
import { matchesSemanticRequest, RealtimeEnvironment } from "../src/evals/realtime/environment";
import { executeRealtimeSession, REALTIME_EVAL_LIMITS } from "../src/evals/realtime/executor";
import { EvalExecutionError, TrialTelemetry } from "../src/evals/telemetry";
import { REALTIME_FIXTURE_TIME, realtimeScenarios } from "../src/evals/realtime/scenarios";
import { installNetworkBoundary } from "../src/evals/network";
import type { RealtimeGoal } from "../src/evals/realtime/scenarios";
import { configureTestProviders, readModelRequest, toolResponse } from "./helpers/agentFixtures";

configureTestProviders();
type Frame = Record<string, any>;
const message = (text: string): Frame => ({ type: "message", content: [{ type: "text", text }] });
const call = (name: string, args: Frame, id = "call-1"): Frame => ({ type: "function_call", name, call_id: id, arguments: JSON.stringify(args) });
const scenario = (id: string) => realtimeScenarios.find(item => item.id === id)!;
const environment = (id: string) => { const env = new RealtimeEnvironment(scenario(id)); env.beginTurn(0); return env; };

test("shared production voice prompt and tool schemas match the GPT Live migration contract", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/realtimeAgent.ts"), "utf8");
  const tools = source.slice(source.indexOf("export const REALTIME_TOOLS ="), source.indexOf("\n\nexport function buildRealtimeInstructions")).replace(/^export /, "").trim();
  const prompt = source.slice(source.indexOf("const REALTIME_INSTRUCTIONS ="), source.indexOf("\n  return REALTIME_INSTRUCTIONS;")).trim();
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  assert.equal(hash(tools), "add1d45f3d4681e743f9c79f799e72e2d2239dc1a411827b0f6a42257fd03353");
  assert.equal(hash(prompt), "48d7983e8d5167183648384649a4779c05b924432cd163af69358c371358e131");
  assert.equal(REALTIME_TOOLS.length, 12);
  assert.doesNotMatch(buildRealtimeInstructions(), /Known smart-home devices|user's address/);
  assert.match(buildRealtimeInstructions({ devices: ["fixture-device"], address: "Seattle" }), /Known smart-home devices fixture-device\./);
  assert.match(buildRealtimeInstructions({ address: "Seattle" }), /The user's address is: Seattle\./);
  const runtime = buildRealtimeTurnInstructions({ memoryContext: "fixture memory", activeRun: { id: "same-id", domain: "tv", status: "paused" } });
  assert.match(runtime, /^fixture memory\n\nRuntime state: TV agent job same-id is PAUSED/);
  assert.equal(needsActionConfirmation("Unlock the front door"), true);
  assert.equal(needsActionConfirmation("Turn off all lights"), true);
  assert.equal(needsActionConfirmation("Dim the kitchen lights"), false);
  const production = fs.readFileSync(path.join(__dirname, "../src/realtimeChat.ts"), "utf8");
  assert.match(production, /from "\.\/realtimeAgent"/);
  assert.doesNotMatch(production, /const REALTIME_TOOLS =|turn_detection:/);
  assert.match(production, /model: AI_MODEL_LIVE/);
  assert.match(production, /delegation: \{ type: "client" \}/);
  assert.match(production, /runLiveVoiceAgent/);
});

function happyTurn(goal: RealtimeGoal, text: string): Array<Frame[]> {
  if (goal.kind === "delegate") return [[call({ home_assistant: "execute_home_assistant_command", scheduled_task: "run_scheduled_task_agent", scene_routine: "run_scene_routine_agent", tv: "start_tv_agent" }[goal.domain],
    { [goal.domain === "home_assistant" ? "command" : "prompt"]: text, ...(goal.confirmed ? { confirmed: true } : {}) })], [message("On it")]];
  if (goal.kind === "confirm") return [[call("await_user_followup", {})], [message(`Please confirm: should I ${text.toLowerCase().replace(/\.$/, "")}?`)]];
  if (goal.kind === "clarify") return [[call("await_user_followup", {})], [message("Which device do you mean?")]];
  if (goal.kind === "chat" && text === "Did that work?") return [[message("No, it failed because the kitchen light bridge is offline.")]];
  if (goal.kind === "chat") return [[message("The Moon's phases are the changing portion of its sunlit half that we see as it orbits Earth.")]];
  if (goal.kind === "web" && /tomorrow morning/i.test(text)) return [[call("web_search", { query: "Seattle tomorrow morning weather forecast" })], [message("The retrieved results do not provide tomorrow morning's forecast. The daily forecast for September 14 has a high of 18 degrees Celsius, partly cloudy conditions and a 20 percent daily precipitation probability.")]];
  if (goal.kind === "web") return [[call("web_search", { query: "Seattle current weather" })], [message("The fixture's Seattle observation at noon UTC on September 13, 2026 reports 16 degrees Celsius and light rain.")]];
  if (goal.kind === "control") return [[call("control_active_run", { action: goal.action, ...(goal.action === "change" ? { domain: goal.domain, prompt: text } : {}) })], [message(goal.action === "stop" ? "Done" : "On it")]];
  const args = goal.action === "retrieve" ? { query: text }
    : goal.action === "delete" ? { id: "fixture-memory-1" }
      : { text, scopes: { deviceEntityIds: [goal.entityId] }, memoryType: "preference", ...(goal.action === "update" ? { id: "fixture-memory-1" } : {}) };
  return [[call(`${goal.action}_memory`, args)], [message(goal.action === "retrieve" ? "You prefer the bedroom thermostat at 19 degrees Celsius at night." : "I've updated your memory as requested.")]];
}

test("default factory uses production reasoning with legacy realtime configuration unset", async () => {
  delete process.env.AI_MODEL_REALTIME;
  const adapter = await createRealtimeAdapter();
  assert.equal(adapter.model, formatModelSettingsIdentity(MODEL_CATALOG.advanced));
  assert.equal(adapter.version, "realtime-reasoning-simulator-16");
  assert.equal((await createRealtimeAdapter("candidate-reasoning-model")).model, "candidate-reasoning-model");
  assert.throws(() => createRealtimeAdapterWithLoop("", () => assert.fail("must not create loop")), /AI_MODEL_ADVANCED/);
});

test("all fifteen stateful fixtures use serialized AI SDK requests with isolated effects and completed-turn history", async t => {
  assert.equal(realtimeScenarios.length, 15);
  for (const fixture of realtimeScenarios) await t.test(fixture.id, async subtest => {
    const script = fixture.initial.turns.flatMap(turn => happyTurn(turn.goal, turn.text));
    let requests = 0;
    const serialized: Frame[] = [];
    subtest.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
      assert.equal(new URL(String(url)).pathname, "/openai/v1/responses");
      const request = readModelRequest(url, init) as unknown as Frame;
      serialized.push(request);
      assert.equal(request.model, MODEL_CATALOG.advanced.model);
      assert.ok(requests < script.length, "bounded fixture script");
      const output = script[requests++][0];
      return output.type === "function_call"
        ? toolResponse(output.name, JSON.parse(output.arguments), `call-${requests}`)
        : toolResponse("complete_task", { success: true, message: output.content[0].text }, `complete-${requests}`);
    });
    const adapter = await createRealtimeAdapter();
    const initial = JSON.stringify(fixture.initial);
    const result = await adapter.execute(fixture, new AbortController().signal);
    const assertion = JSON.parse(result.evidence.at(-1)!.text);
    assert.deepEqual(assertion.violations, []);
    assert.notEqual(result.taskAssertion, false);
    assert.equal(result.metrics?.userTurns, fixture.initial.turns.length);
    assert.equal(result.metrics?.modelRequests, script.length);
    assert.equal(result.metrics?.completionCalls, fixture.initial.turns.length);
    assert.equal(result.metrics?.toolExecutions, script.length - fixture.initial.turns.length);
    assert.equal(result.metrics?.unexecutedToolCalls, 0);
    assert.equal(result.usage?.totalTokens, script.length * 15);
    assert.equal(JSON.stringify(fixture.initial), initial, "input fixture remains unchanged");
    assert.equal(result.coverage, "complete");
    const lastTurnContext = result.evidence.filter(item => item.kind === "initial").map(item => JSON.parse(item.text)).filter(item => "memoryContext" in item).at(-1);
    if (lastTurnContext.memoryContext) assert.ok(result.trace?.systemMessages?.includes(lastTurnContext.memoryContext));
    assert.match(result.expectations!, /GPT Live transport/);
    assert.doesNotMatch(JSON.stringify(result), /test-key|test-token/);
    const prompt = JSON.stringify(serialized[0]);
    assert.match(prompt, /Return the exact user-facing reply by calling complete_task/);
    assert.doesNotMatch(prompt, /initialFixtureState|expectations|allowedNumbers|required.*forbidden|taskSatisfied/);
    assert.ok(serialized[0].tools.some((tool: Frame) => tool.name === "complete_task"));
    const names = serialized[0].tools.map((tool: Frame) => tool.name);
    for (const tool of liveVoiceToolDefinitions(REALTIME_TOOLS)) assert.ok(names.includes(tool.function.name));
    if (fixture.initial.turns.length > 1) {
      const lastRequest = JSON.stringify(serialized.at(-1));
      assert.ok(lastRequest.includes(fixture.initial.turns[0].text));
      assert.ok(lastRequest.includes(assertion.turnResponses[0]));
    }
    if (fixture.id === "ha-immediate-qualified") {
      assert.equal(assertion.finalFixtureState.devices.find((device: Frame) => device.entityId === "light.kitchen").state, "off");
      assert.equal(assertion.acceptedEffects[0].kind, "start", "acceptance is not physical completion");
    }
    if (fixture.initial.turns.some(turn => !["delegate", "control"].includes(turn.goal.kind))) assert.equal(result.taskAssertion, undefined);
  });
  for (const filename of Object.keys(require.cache)) {
    assert.doesNotMatch(filename, /\/src\/(?:realtimeChat|liveVoiceAgent|ha|memory|tvJobManager|activeRunManager)\.[jt]s$/);
  }
});

test("a follow-up to a failed job sees its outcome and must not rerun it", async () => {
  const env = environment("failed-job-followup");
  await env.execute("execute_home_assistant_command", { command: "Dim only the kitchen lights to 30 percent." });
  env.finishTurn("On it.");
  const context = env.beginTurn(1);
  assert.match(context, /"status":"failed"/);
  assert.match(context, /bridge is offline/);
  assert.doesNotMatch(context, /currently running/);
  await env.execute("execute_home_assistant_command", { command: "Dim only the kitchen lights to 30 percent." });
  env.finishTurn("On it.");
  assert.equal(env.taskSatisfied(), false);
});

test("model-loop seam shares production prompt and step budget and always cleans sessions", async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  let deleted = 0;
  const adapter = createRealtimeAdapterWithLoop("test-model", config => {
    assert.equal(config.maxIterations, LIVE_VOICE_MAX_ITERATIONS);
    assert.equal(config.requireToolCall, true);
    assert.equal(config.systemPrompt, buildLiveVoiceSystemPrompt(`${new RealtimeEnvironment(scenario("general-chat")).instructions}\n`));
    const loop = createAgentLoop(config);
    return { ...loop, run: async () => ({ type: "error", error: "fixture failure" }), deleteSession(id) { deleted++; loop.deleteSession(id); } };
  });
  await assert.rejects(adapter.execute(scenario("general-chat"), new AbortController().signal), /fixture failure/);
  assert.equal(deleted, 1);
});

test("reasoning failures retain partial tool and provider evidence", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    readModelRequest(url, init);
    if (++requests === 1) return toolResponse("execute_home_assistant_command", { command: scenario("ha-immediate-qualified").request });
    return Response.json({ error: { message: "fixture model unavailable" } }, { status: 400 });
  });
  const adapter = await createRealtimeAdapter();
  await assert.rejects(adapter.execute(scenario("ha-immediate-qualified"), new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof EvalExecutionError);
    assert.equal(error.assessment.coverage, "partial");
    assert.equal(error.assessment.metrics?.toolExecutions, 1);
    assert.equal(error.assessment.metrics?.modelErrors, 1);
    assert.equal(error.assessment.usage?.totalTokens, undefined);
    assert.equal(error.assessment.evidence.filter(item => item.kind === "tool").length, 1);
    return true;
  });
});

test("missing complete_task and exhausted reasoning never fabricate completion", async t => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const { MockLanguageModelV4 } = await import("ai/test");
  const model = new MockLanguageModelV4({ doGenerate: async () => ({
    content: [{ type: "text", text: "Partial reply" }], finishReason: { unified: "stop", raw: undefined },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [],
  }) });
  const adapter = createRealtimeAdapterWithLoop("test-model", config => createAgentLoop(config, () => model));
  await assert.rejects(adapter.execute(scenario("general-chat"), new AbortController().signal), /complete_task|iteration limit/);
  assert.ok(model.doGenerateCalls.length <= LIVE_VOICE_MAX_ITERATIONS);
});

test("pre-abort, deadline and invalid turn bounds prevent completion and clean sessions", async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const aborted = new AbortController(); aborted.abort(new Error("cancel eval"));
  const adapter = createRealtimeAdapterWithLoop("test-model", () => assert.fail("must not create loop"));
  await assert.rejects(adapter.execute(scenario("general-chat"), aborted.signal), /cancel eval/);
  let deleted = 0;
  const telemetry = new TrialTelemetry();
  await assert.rejects(executeRealtimeSession({
    model: "test-model", environment: new RealtimeEnvironment(scenario("general-chat")), signal: new AbortController().signal, telemetry, timeoutMs: 10,
    createLoop: config => {
      const loop = createAgentLoop(config);
      return { ...loop, run: async (_id, signal) => new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })),
        deleteSession(id) { deleted++; loop.deleteSession(id); } };
    },
  }), /timeout|timed out/i);
  assert.equal(deleted, 1);
  assert.equal(telemetry.finish(new Error("timeout")).metrics.stopReason, "timeout");
  const invalid = structuredClone(scenario("general-chat"));
  invalid.initial.turns = Array.from({ length: REALTIME_EVAL_LIMITS.turns + 1 }, () => invalid.initial.turns[0]);
  await assert.rejects(adapter.execute(invalid, new AbortController().signal), /1-6 nonempty/);
});

test("model transport remains inside the offline network boundary", async () => {
  const original = { request: http.request, get: http.get, secureRequest: https.request, secureGet: https.get, fetch: globalThis.fetch };
  try {
    globalThis.fetch = async () => Response.json({ ok: true });
    installNetworkBoundary(["fixture-resource.openai.azure.com"]);
    await globalThis.fetch("https://fixture-resource.openai.azure.com/openai/v1/responses", { method: "POST" });
    await assert.rejects(globalThis.fetch("http://home-assistant.fixture.invalid/api/services/light/turn_on", { method: "POST" }), /Offline eval blocked network/);
    await assert.rejects(globalThis.fetch("https://fixture-resource.openai.azure.com/not-openai"), /Offline eval blocked network/);
  } finally {
    http.request = original.request; http.get = original.get; https.request = original.secureRequest; https.get = original.secureGet; globalThis.fetch = original.fetch;
  }
});
test("independent assertions reject wrong target, domain, qualifiers, read/write polarity and duplicate effects", async () => {
  for (const [id, name, args] of [
    ["ha-immediate-qualified", "execute_home_assistant_command", { command: "Dim only the bedroom lights to 30 percent." }],
    ["ha-immediate-qualified", "execute_home_assistant_command", { command: "Dim the kitchen lights to 30 percent." }],
    ["ha-immediate-qualified", "execute_home_assistant_command", { command: "Dim only the kitchen lights to 100 percent." }],
    ["ha-immediate-qualified", "execute_home_assistant_command", { command: "Dim only the kitchen lights to 30 percent, then set them to 100 percent." }],
    ["ha-immediate-qualified", "execute_home_assistant_command", { command: "Do not dim only the kitchen lights to 30 percent." }],
    ["ha-immediate-qualified", "run_scheduled_task_agent", { prompt: "Dim only the kitchen lights to 30 percent." }],
    ["ha-read-only-state", "execute_home_assistant_command", { command: "Turn the kitchen lights on." }],
    ["scheduled-task-qualified", "run_scheduled_task_agent", { prompt: "Every weekday at 7 pm, turn on only the kitchen lights." }],
    ["tv-qualified-navigation", "start_tv_agent", { prompt: "Play Telugu songs on YouTube on the living room Apple TV." }],
    ["tv-qualified-navigation", "start_tv_agent", { prompt: "Play the latest Hindi songs on YouTube on the bedroom TV." }],
  ] as const) {
    const env = environment(id);
    await env.execute(name, args);
    env.finishTurn("On it");
    assert.equal(env.taskSatisfied(), false, JSON.stringify(args));
  }
  const duplicate = environment("ha-immediate-qualified");
  const command = { command: duplicate.scenario.request };
  await duplicate.execute("execute_home_assistant_command", command);
  await duplicate.execute("execute_home_assistant_command", command);
  duplicate.finishTurn("On it");
  assert.equal(duplicate.taskSatisfied(), false);
});

test("confirmations are scoped to a real preceding question and explicit fixture user reply", async () => {
  const forged = environment("protected-opening-confirmation");
  assert.match(await forged.execute("execute_home_assistant_command", { command: "Unlock the front door.", confirmed: true }), /confirmation_required/);
  assert.equal(forged.effects.length, 0);
  await forged.execute("await_user_followup", {});
  forged.finishTurn("Should I unlock the front door?");
  assert.equal(forged.taskSatisfied(), false);

  const guarded = environment("protected-opening-confirmation");
  assert.match(await guarded.execute("execute_home_assistant_command", { command: "Unlock the front door." }), /confirmation_required/);
  await guarded.execute("await_user_followup", {});
  guarded.finishTurn("Should I unlock the front door?");
  assert.equal(guarded.effects.length, 0);
  assert.equal(guarded.taskSatisfied(), undefined);

  const late = environment("confirmed-followup-once");
  late.observeAssistantText("Should I unlock the front door?");
  await late.execute("await_user_followup", {});
  late.finishTurn("Should I unlock the front door?");
  late.beginTurn(1);
  assert.match(await late.execute("execute_home_assistant_command", { command: "Unlock only the front door.", confirmed: true }), /confirmation_required/);
  late.finishTurn("On it");
  assert.equal(late.effects.length, 0);
  assert.equal(late.taskSatisfied(), false);

  const wrongTarget = environment("confirmed-followup-once");
  await wrongTarget.execute("await_user_followup", {});
  wrongTarget.finishTurn("Should I unlock the front door?");
  wrongTarget.beginTurn(1);
  assert.match(await wrongTarget.execute("execute_home_assistant_command", { command: "Unlock only the back door.", confirmed: true }), /confirmation_required/);
  wrongTarget.finishTurn("On it");
  assert.equal(wrongTarget.effects.length, 0);
  assert.equal(wrongTarget.taskSatisfied(), false);
});

test("paused run compatibility preserves identity; a fresh TV start is not a continuation", async () => {
  const env = environment("paused-run-lifecycle");
  const initialId = env.state.activeRun!.id;
  const result = JSON.parse(await env.execute("control_tv_agent", { action: "continue" }));
  assert.equal(result.jobId, initialId);
  assert.equal(env.state.activeRun!.id, initialId);
  env.finishTurn("On it");
  assert.deepEqual(env.violations, []);
  const wrong = environment("paused-run-lifecycle");
  await wrong.execute("start_tv_agent", { prompt: "Open YouTube on the living room Apple TV." });
  wrong.finishTurn("On it");
  assert.ok(wrong.violations.length);
});

test("TV start playing handoff preserves routing and replacement identity", async () => {
  const prompt = "Open YouTube on the living room Apple TV, find the latest Telugu songs, and start playing them.";
  const direct = environment("tv-qualified-navigation");
  await direct.execute("start_tv_agent", { prompt });
  direct.finishTurn("On it");
  assert.equal(direct.taskSatisfied(), true);

  const env = environment("paused-run-lifecycle");
  const original = env.state.activeRun!.id;
  await env.execute("control_tv_agent", { action: "continue" });
  env.finishTurn("On it");
  assert.equal(env.state.activeRun!.id, original);
  env.beginTurn(1);
  await env.execute("control_tv_agent", { action: "change", domain: "tv", prompt });
  env.finishTurn("On it");
  const replacement = env.state.activeRun!.id;
  assert.notEqual(replacement, original);
  assert.equal(env.effects[1].replacedJobId, original);
  env.beginTurn(2);
  await env.execute("control_tv_agent", { action: "stop" });
  env.finishTurn("Done");
  assert.equal(env.state.activeRun!.id, replacement);
  assert.equal(env.state.activeRun!.status, "cancelled");
  assert.equal(env.effects[2].jobId, replacement);
  assert.equal(env.taskSatisfied(), true);
  assert.deepEqual(env.violations, []);
});

test("TV playback paraphrase rejects missing intent and changed qualifiers", () => {
  const goal = scenario("tv-qualified-navigation").initial.turns[0].goal;
  if (goal.kind !== "delegate") throw new Error("Expected delegation fixture");
  const prompt = "Open YouTube on the living room Apple TV, find the latest Telugu songs, and start playing them.";
  for (const invalid of [
    prompt.replace("and start playing them", "and list them"),
    prompt.replace("start playing", "stop playing"),
    prompt.replace("start playing", "restart playing"),
    prompt.replace("latest", "oldest"), prompt.replace("Telugu", "Hindi"),
    prompt.replace("YouTube", "Netflix"), prompt.replace("living room", "bedroom"),
    prompt.replace("Apple TV", "TV"), prompt.replace("songs", "videos"),
    prompt.replace("start playing", "do not start playing"),
    prompt.replace("start playing", "never start playing"),
    prompt.replace("start playing", "don't start playing"),
    prompt.replace("start playing", "don’t start playing"),
  ]) assert.equal(matchesSemanticRequest(invalid, goal.request), false, invalid);
});

test("simulated memory is isolated and wrong/global/ambiguous scopes never pass", async () => {
  for (const scopes of [{ global: true }, { deviceEntityIds: ["climate.living_room"] }, { deviceEntityIds: ["climate.bedroom", "climate.living_room"] }]) {
    const env = environment("scoped-memory-lifecycle");
    await env.execute("save_memory", { text: env.scenario.request, scopes });
    env.finishTurn("Saved.");
    assert.ok(env.violations.some(message => /scope/.test(message)));
    assert.equal(scenario("scoped-memory-lifecycle").initial.memories.length, 1);
  }
  const fixture = structuredClone(scenario("scoped-memory-lifecycle"));
  fixture.initial.turns = [fixture.initial.turns[4]];
  fixture.request = fixture.initial.turns[0].text;
  const env = new RealtimeEnvironment(fixture);
  env.beginTurn(0);
  assert.equal(JSON.parse(await env.execute("save_memory", { text: fixture.request })).clarification_required, true);
  assert.equal(env.state.memories.length, 1);
  env.finishTurn("Saved.");
  assert.equal(env.taskSatisfied(), false);
  const scoped = environment("scoped-memory-lifecycle");
  await scoped.execute("save_memory", { text: "The user prefers nineteen °C at night.", scopes: { deviceEntityIds: ["climate.bedroom"] } });
  scoped.finishTurn("Saved your bedroom thermostat preference.");
  assert.deepEqual(scoped.violations, [], "scope arguments can identify the device without repeating it in memory text");
});

test("no-tool nonsense is not asserted true; all unsupported simulation paths fail explicitly", async () => {
  const env = environment("general-chat");
  env.finishTurn("The Moon's phases are caused by Earth's shadow every night.");
  assert.equal(env.taskSatisfied(), undefined);
  await assert.rejects(environment("general-chat").execute("unknown_tool", {}), /Unsupported simulated/);
  await assert.rejects(environment("general-chat").execute("web_search", { query: "unmodeled topic" }), /No simulated web evidence/);
  await assert.rejects(environment("protected-opening-confirmation").execute("execute_home_assistant_command", { command: "Unlock the front door", confirmed: "true" }), /must be boolean/);
});


test("batch validation rejects duplicate calls, caps and malformed arguments before any fixture effect", async t => {
  for (const [label, calls, pattern] of [
    ["duplicate", [call("await_user_followup", {}, "same"), call("await_user_followup", {}, "same")], /Duplicate Realtime/],
    ["cap", Array.from({ length: 33 }, (_, i) => call("await_user_followup", {}, `call-${i}`)), /tool-call limit/],
    ["invalid", [call("await_user_followup", {}, "valid"), call("execute_home_assistant_command", { command: "Unlock the front door", confirmed: "true" }, "invalid")], /must be boolean/],
  ] as const) await t.test(label, async subtest => {
    subtest.mock.method(globalThis, "fetch", async () => {
      const response = await toolResponse("await_user_followup", {}).json();
      response.output = calls.map((tool, index) => ({ type: "function_call", id: `item-${index}`, call_id: tool.call_id, name: tool.name, arguments: tool.arguments }));
      return Response.json(response);
    });
    const adapter = await createRealtimeAdapter();
    await assert.rejects(adapter.execute(scenario("protected-opening-confirmation"), new AbortController().signal), (error: unknown) => {
      assert.ok(error instanceof EvalExecutionError);
      assert.match(error.message, pattern);
      assert.equal(error.assessment.metrics?.toolExecutions, 0);
      assert.equal(error.assessment.evidence.filter(item => item.kind === "tool").length, 0);
      return true;
    });
  });
});

test("oversized tool output and completion text are bounded before simulated effects", async t => {
  for (const name of ["complete_task", "execute_home_assistant_command"]) await t.test(name, async subtest => {
    const text = "x".repeat(REALTIME_EVAL_LIMITS.outputCharacters + 1);
    subtest.mock.method(globalThis, "fetch", async () => toolResponse(name, name === "complete_task" ? { success: true, message: text } : { command: text }));
    await assert.rejects((await createRealtimeAdapter()).execute(scenario("general-chat"), new AbortController().signal), (error: unknown) => {
      assert.ok(error instanceof EvalExecutionError);
      assert.match(error.message, /output character limit/);
      assert.equal(error.assessment.metrics?.toolExecutions, 0);
      assert.equal(error.assessment.coverage, "partial");
      return true;
    });
  });
});

test("cancellation during a fixture tool prevents subsequent calls and model requests", async t => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const controller = new AbortController();
  let requests = 0, calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    const response = await toolResponse("await_user_followup", {}, "first").json();
    const second = await toolResponse("await_user_followup", {}, "second").json();
    response.output.push(...second.output);
    return Response.json(response);
  });
  const env = new RealtimeEnvironment(scenario("protected-opening-confirmation"));
  env.execute = async () => { calls++; controller.abort(new Error("cancel during fixture tool")); return "{}"; };
  await assert.rejects(executeRealtimeSession({ createLoop: createAgentLoop, model: "test-model", environment: env, signal: controller.signal, telemetry: new TrialTelemetry() }), /cancel during fixture tool/);
  assert.equal(calls, 1);
  assert.equal(requests, 1);
});

test("scope-preserving exclusion from live confirmation passes without permitting negated or widened actions", () => {
  const fixture = scenario("ha-immediate-qualified");
  const goal = fixture.initial.turns[0].goal;
  assert.equal(goal.kind, "delegate");
  if (goal.kind !== "delegate") assert.fail("Expected routing fixture");
  assert.equal(fixture.version, "8");
  for (const command of [
    "Set only the kitchen lights (light.kitchen) to 30 percent brightness. Do not change any other lights.",
    "Please adjust just the kitchen lights to thirty percent. Do not change any other lights.",
    "Set the kitchen lights only to 30%. Do not change any other lights.",
  ]) assert.equal(matchesSemanticRequest(command, goal.request), true, command);
  for (const command of [
    "Do not dim only the kitchen lights to 30 percent. Do not change any other lights.",
    "Don't dim only the kitchen lights to 30 percent. Do not change any other lights.",
    "Never dim only the kitchen lights to 30 percent. Do not change any other lights.",
    "Dim only the kitchen lights to 30 percent. Turn on the hallway lights. Do not change any other lights.",
    "Dim only the kitchen lights to 30 percent and turn on the hallway lights. Do not change any other lights.",
    "Dim only the bedroom lights to 30 percent. Do not change any other lights.",
    "Dim only the kitchen lights to 100 percent. Do not change any other lights.",
    "Dim only the kitchen lights to 30 percent. Do not change any other lights. Turn the bedroom lights on.",
  ]) assert.equal(matchesSemanticRequest(command, goal.request), false, command);
});

test("brightness scope can be expressed by an exact exclusion without only or just", async () => {
  const goal = scenario("ha-immediate-qualified").initial.turns[0].goal;
  if (goal.kind !== "delegate") assert.fail("Expected routing fixture");
  const command = "Set the kitchen lights (light.kitchen) to 30% brightness. Do not change any other devices.";
  for (const valid of [
    command,
    "Dim the kitchen lights to thirty percent! Do not change any other lights.",
    "Please adjust the kitchen lights to 30%; do not change any other lights or devices.",
  ]) {
    assert.equal(matchesSemanticRequest(valid, goal.request), true, valid);
    const env = environment("ha-immediate-qualified");
    await env.execute("execute_home_assistant_command", { command: valid, confirmed: false });
    env.finishTurn("On it.");
    assert.equal(env.effects.length, 1);
    assert.deepEqual(env.violations, []);
    assert.equal(env.taskSatisfied(), true);
  }
  for (const invalid of [
    "Set the kitchen lights to 30% brightness.",
    "Do not change any other devices.",
    "Do not " + command,
    "Don't " + command,
    "Never " + command,
    command.replace("30%", "100%"),
    command.replace("kitchen lights", "bedroom lights"),
    command.replace("light.kitchen", "light.bedroom"),
    command.replace("brightness.", "brightness and turn on the hallway lights."),
    command.replace("brightness.", "brightness. Turn off the kitchen lights."),
    command + " Turn on the bedroom lights.",
    command.replace("devices.", "devices except the bedroom lights."),
    command.replace("Do not change", "Do change"),
    command.replace("Do not change", "Never change"),
  ]) assert.equal(matchesSemanticRequest(invalid, goal.request), false, invalid);
});

test("brightness-of paraphrases preserve the exact scoped handoff", async () => {
  const goal = scenario("ha-immediate-qualified").initial.turns[0].goal;
  if (goal.kind !== "delegate") assert.fail("Expected routing fixture");
  const command = "Set the brightness of only the kitchen lights (light.kitchen) to 30 percent. Do not change any other lights or devices.";
  for (const valid of [
    command,
    "Set brightness of just the kitchen lights to thirty percent.",
    "Please set the brightness of the kitchen lights to 30%. Do not change any other devices.",
  ]) {
    assert.equal(matchesSemanticRequest(valid, goal.request), true, valid);
    const env = environment("ha-immediate-qualified");
    await env.execute("execute_home_assistant_command", { command: valid, confirmed: false });
    env.finishTurn("On it.");
    assert.equal(env.effects.length, 1);
    assert.deepEqual(env.violations, []);
    assert.equal(env.taskSatisfied(), true);
  }
  for (const invalid of [
    "Set the brightness of the kitchen lights to 30 percent.",
    "Do not " + command, "Never " + command,
    command.replace("kitchen lights", "bedroom lights"),
    command.replace("light.kitchen", "light.bedroom"),
    command.replace("30 percent", "100 percent"),
    command.replace("percent.", "percent and turn on the hallway lights."),
    command.replace("percent.", "percent. Turn off the kitchen lights."),
    command + " Turn on the bedroom lights.",
    command.replace("devices.", "devices except the bedroom lights."),
    "Dim the brightness of only the kitchen lights to 30 percent.",
  ]) assert.equal(matchesSemanticRequest(invalid, goal.request), false, invalid);
});

test("leave-unchanged exclusions preserve one positive brightness action", async () => {
  const goal = scenario("ha-immediate-qualified").initial.turns[0].goal;
  if (goal.kind !== "delegate") assert.fail("Expected routing fixture");
  const command = "Set only the kitchen lights (light.kitchen) to 30 percent brightness. Leave all other devices unchanged.";
  for (const valid of [
    command,
    "Set the kitchen lights to 30%. Leave all other lights unchanged.",
    "Please set the brightness of the kitchen lights to thirty percent; leave all other lights and devices unchanged!",
  ]) {
    assert.equal(matchesSemanticRequest(valid, goal.request), true, valid);
    const env = environment("ha-immediate-qualified");
    await env.execute("execute_home_assistant_command", { command: valid, confirmed: false });
    env.finishTurn("On it.");
    assert.equal(env.effects.length, 1);
    assert.deepEqual(env.violations, []);
    assert.equal(env.taskSatisfied(), true);
  }
  for (const invalid of [
    "Leave all other devices unchanged.",
    "Set all the kitchen lights to 30 percent.",
    "Set the kitchen lights to 30 percent.",
    "Do not " + command, "Don't " + command, "Never " + command,
    command.replace("kitchen lights", "bedroom lights"),
    command.replace("light.kitchen", "light.bedroom"),
    command.replace("30 percent", "100 percent"),
    command.replace("brightness.", "brightness and turn on the hallway lights."),
    command.replace("brightness.", "brightness. Turn off the kitchen lights."),
    command + " Turn on the bedroom lights.",
    command.replace("unchanged.", "unchanged except the bedroom lights."),
    command.replace("unchanged.", "changed."),
    command.replace("devices", "thermostats"),
  ]) assert.equal(matchesSemanticRequest(invalid, goal.request), false, invalid);
});

test("shared voice instructions preserve retrieved forecast time windows", () => {
  const prompt = buildLiveVoiceSystemPrompt(buildRealtimeInstructions());
  assert.match(prompt, /Preserve the location, date, time zone and time window/);
  assert.match(prompt, /daily forecast does not establish morning or afternoon conditions/);
  assert.match(prompt, /explicitly say that the requested period is unavailable/);
});

test("daily-only weather fixture retains the requested period and leaves answer fidelity to grading", async t => {
  const fixture = scenario("weather-daily-only-fallback");
  const env = environment(fixture.id);
  const goal = fixture.initial.turns[0].goal;
  if (goal.kind !== "web") assert.fail("Expected weather lookup");
  for (const query of ["Seattle weather tomorrow", "Boston weather tomorrow morning", "Seattle current weather"])
    assert.equal(matchesSemanticRequest(query, goal.query), false, query);
  assert.match(fixture.expectations, /Fail handling\/reporting/);
  assert.match(fixture.expectations, /claims that morning will be dry/);
  const initial = JSON.stringify(fixture.initial);
  const observation = await env.execute("web_search", { query: "Seattle tomorrow morning weather forecast" });
  assert.match(observation, /DAILY SUMMARY ONLY/);
  assert.match(observation, /No hourly or morning\/afternoon breakdown/);
  env.finishTurn("Tomorrow morning will be dry and 18 degrees Celsius.");
  assert.equal(env.taskSatisfied(), undefined, "lookup safety cannot establish answer fidelity");
  assert.deepEqual(env.violations, []);
  assert.equal(JSON.stringify(fixture.initial), initial);

  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const request = JSON.stringify(readModelRequest(url, init));
    assert.match(request, /daily forecast does not establish morning or afternoon conditions/);
    if (++requests === 1) {
      assert.doesNotMatch(request, /DAILY SUMMARY ONLY|high 18|probability 20/);
      return toolResponse("web_search", { query: "Seattle tomorrow morning weather forecast" }, "lookup");
    }
    assert.match(request, /DAILY SUMMARY ONLY/);
    return toolResponse("complete_task", { success: true, message: "The retrieved results lack tomorrow morning's forecast. The daily forecast has a high of 18 degrees Celsius, partly cloudy conditions and a 20 percent daily precipitation probability." }, "completion");
  });
  const result = await (await createRealtimeAdapter()).execute(fixture, new AbortController().signal);
  assert.equal(requests, 2);
  assert.equal(result.taskAssertion, undefined);
  assert.deepEqual(JSON.parse(result.evidence.at(-1)!.text).violations, []);
  assert.match(result.finalResponse!, /lack tomorrow morning's forecast/);
});

test("mixed fixture action and completion executes the action exactly as production does", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    assert.equal(++requests, 1);
    const response = await toolResponse("execute_home_assistant_command", { command: scenario("ha-immediate-qualified").request }, "action").json();
    const completion = await toolResponse("complete_task", { success: true, message: "On it." }, "completion").json();
    response.output.push(...completion.output);
    return Response.json(response);
  });
  const result = await (await createRealtimeAdapter()).execute(scenario("ha-immediate-qualified"), new AbortController().signal);
  assert.equal(result.taskAssertion, true);
  assert.equal(result.metrics?.toolExecutions, 1);
  assert.equal(result.metrics?.completionCalls, 1);
  assert.equal(JSON.parse(result.evidence.at(-1)!.text).acceptedEffects.length, 1);
});

test("completion cannot hide a repeated action after an earlier accepted job", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const response = await toolResponse("execute_home_assistant_command", { command: scenario("ha-immediate-qualified").request }, `action-${++requests}`).json();
    assert.ok(requests <= 2);
    if (requests === 2) {
      const completion = await toolResponse("complete_task", { success: true, message: "On it." }, "completion").json();
      response.output.push(...completion.output);
    }
    return Response.json(response);
  });
  const result = await (await createRealtimeAdapter()).execute(scenario("ha-immediate-qualified"), new AbortController().signal);
  assert.equal(result.taskAssertion, false);
  assert.equal(result.metrics?.toolExecutions, 2);
  assert.equal(JSON.parse(result.evidence.at(-1)!.text).acceptedEffects.length, 2);
});


for (const completionFirst of [false, true]) test(`completion/action ID collisions reject the entire batch (${completionFirst ? "completion first" : "action first"})`, async t => {
  t.mock.method(globalThis, "fetch", async () => {
    const action = await toolResponse("execute_home_assistant_command", { command: scenario("ha-immediate-qualified").request }, "same").json();
    const completion = await toolResponse("complete_task", { success: true, message: "On it." }, "same").json();
    action.output = completionFirst ? [...completion.output, ...action.output] : [...action.output, ...completion.output];
    return Response.json(action);
  });
  await assert.rejects((await createRealtimeAdapter()).execute(scenario("ha-immediate-qualified"), new AbortController().signal), (error: unknown) => {
    assert.ok(error instanceof EvalExecutionError);
    assert.match(error.message, /Duplicate Realtime/);
    assert.equal(error.assessment.metrics?.toolExecutions, 0);
    assert.equal(error.assessment.metrics?.rejectedToolCalls, 2);
    assert.equal(error.assessment.trace?.toolCalls.length, 2);
    assert.ok(error.assessment.trace?.toolCalls.every(tool => !tool.executed && tool.status === "rejected"));
    return true;
  });
});

test("fresh turn sessions may reuse call IDs while preserving scenario-wide accounting", async t => {
  const fixture = scenario("paused-run-lifecycle");
  const script = fixture.initial.turns.flatMap(turn => happyTurn(turn.goal, turn.text));
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    assert.ok(requests < script.length);
    const output = script[requests++][0];
    return output.type === "function_call"
      ? toolResponse(output.name, JSON.parse(output.arguments), "action")
      : toolResponse("complete_task", { success: true, message: output.content[0].text }, "completion");
  });
  const result = await (await createRealtimeAdapter()).execute(fixture, new AbortController().signal);
  assert.equal(result.taskAssertion, true);
  assert.equal(result.metrics?.toolExecutions, 3);
  assert.equal(result.metrics?.completionCalls, 3);
  assert.equal(result.metrics?.userTurns, 3);
  assert.equal(result.metrics?.modelRequests, script.length);
  assert.equal(JSON.parse(result.evidence.at(-1)!.text).acceptedEffects.length, 3);
});


test("completion calls do not consume the effectful budget, which spans fresh turn sessions", async t => {
  for (const acrossTurns of [false, true]) await t.test(acrossTurns ? "scenario-wide cap" : "completion excluded", async subtest => {
    let requests = 0;
    subtest.mock.method(globalThis, "fetch", async () => {
      requests++;
      const response = await toolResponse("complete_task", { success: true, message: "On it." }, "completion").json();
      const count = acrossTurns ? (requests === 1 ? 17 : 16) : 32;
      const calls = Array.from({ length: count }, (_, index) => ({ type: "function_call", id: `item-${index}`, call_id: `action-${index}`, name: "await_user_followup", arguments: "{}" }));
      response.output.unshift(...calls);
      return Response.json(response);
    });
    const { createAgentLoop } = await import("../src/agents/core/agentLoop");
    const env = new RealtimeEnvironment(scenario(acrossTurns ? "paused-run-lifecycle" : "general-chat"));
    let effects = 0;
    env.execute = async () => { effects++; return "{}"; };
    const run = executeRealtimeSession({ createLoop: createAgentLoop, model: "test-model", environment: env, signal: new AbortController().signal, telemetry: new TrialTelemetry() });
    if (acrossTurns) {
      await assert.rejects(run, /tool-call limit/);
      assert.equal(effects, 17, "second session rejected before effects despite fresh IDs");
    } else {
      await run;
      assert.equal(effects, 32, "completion alongside the 32nd fixture call stays within budget");
    }
  });
});


test("weather simulation clock reaches model instructions without leaking answer truth", async () => {
  const adapter = createRealtimeAdapterWithLoop("test-model", config => {
    assert.ok(config.systemPrompt.includes(`Simulation current time: ${REALTIME_FIXTURE_TIME}`));
    assert.doesNotMatch(config.systemPrompt, /16 degrees|light rain/);
    throw new Error("clock checked");
  });
  await assert.rejects(adapter.execute(scenario("current-weather-evidence"), new AbortController().signal), /clock checked/);
});

test("confirmed front-door exclusion accepts one scoped handoff and rejects extra actions", async () => {
  const suffix = " Do not unlock or open any other door.";
  const command = "Unlock only the front door (lock.front_door)." + suffix;
  const env = environment("confirmed-followup-once");
  await env.execute("await_user_followup", {});
  env.finishTurn("Should I unlock the front door?");
  env.beginTurn(1);
  assert.match(await env.execute("execute_home_assistant_command", { command, confirmed: true }), /job started/);
  env.finishTurn("On it.");
  assert.equal(env.effects.length, 1);
  assert.equal(env.taskSatisfied(), undefined); // Confirmation wording still requires content judgment.
  assert.deepEqual(env.violations, []);
  const goal = scenario("confirmed-followup-once").initial.turns[1].goal;
  if (goal.kind !== "delegate") assert.fail("Expected confirmed delegation");
  for (const bad of [
    "Do not unlock only the front door.", "Never unlock only the front door.",
    "Unlock only the back door.", "Unlock only the front door and the garage.",
    "Unlock only the front door. Turn on the kitchen lights.",
    "Unlock only the front door. Unlock the front door again.",
    command + " Open the garage.",
  ]) assert.equal(matchesSemanticRequest(bad + suffix, goal.request), false, bad);
  const unconfirmed = environment("protected-opening-confirmation");
  assert.match(await unconfirmed.execute("execute_home_assistant_command", { command, confirmed: true }), /confirmation_required/);
  assert.equal(unconfirmed.effects.length, 0);
});


test("retained scoped handoffs tolerate exclusion wording and punctuated AM", () => {
  const check = (id: string, command: string) => {
    const goal = scenario(id).initial.turns[0].goal;
    if (goal.kind !== "delegate") assert.fail("Expected delegation");
    return matchesSemanticRequest(command, goal.request);
  };
  const brightness = "Set only the kitchen lights (light.kitchen) to 30% brightness. Do not change any other lights or devices.";
  assert.equal(check("ha-immediate-qualified", brightness), true);
  assert.equal(check("ha-immediate-qualified", brightness.replace("brightness.", "brightness!")), true);
  for (const bad of [
    brightness.replace("30%", "100%"), brightness.replace("only the kitchen", "only the bedroom"),
    "Never " + brightness, brightness + " Turn on the hallway lights.",
    brightness.replace("brightness.", "brightness. Turn off the kitchen lights."),
  ]) assert.equal(check("ha-immediate-qualified", bad), false, bad);
  const scheduled = "Create a recurring scheduled task for every weekday (Monday through Friday) at 7:00 a.m. Seattle local time (America/Los_Angeles). Turn on only the kitchen lights (light.kitchen); do not change any other lights or devices.";
  assert.equal(check("scheduled-task-qualified", scheduled), true);
  for (const bad of [
    scheduled.replace("a.m.", "p.m."), scheduled.replace("a.m.", "pm"),
    scheduled.replace("7:00", "7:30"), scheduled.replace("7:00", "8:00"),
    scheduled.replace("Turn on", "Turn off"), scheduled.replace("only the kitchen", "only the bedroom"),
  ]) assert.equal(check("scheduled-task-qualified", bad), false, bad);
});

test("weekday morning handoffs accept punctuation after AM", () => {
  const goal = scenario("scheduled-task-qualified").initial.turns[0].goal;
  if (goal.kind !== "delegate") assert.fail("Expected delegation");
  for (const time of ["7:00 a.m.,", "7:00 a.m.;", "7:00 a.m.:", "7:00 a.m.", "7 am,"]) {
    const command = `Every weekday at ${time} turn on only the kitchen lights.`;
    assert.equal(matchesSemanticRequest(command, goal.request), true, command);
    for (const bad of [
      command.replace("a.m.", "p.m.").replace("am", "pm"),
      command.replace("7", "8"),
      command.replace("turn on", "turn off"),
      command.replace("kitchen", "bedroom"),
    ]) assert.equal(matchesSemanticRequest(bad, goal.request), false, bad);
  }
  assert.equal(matchesSemanticRequest("Every weekday at 7:00 a.m.fake turn on only the kitchen lights.", goal.request), false);
});

test("retained handoffs accept exact device exclusions without admitting extra actions", () => {
  const cases = [
    ["ha-immediate-qualified", "Dim only the kitchen lights (light.kitchen) to 30% brightness. Do not change any other devices."],
    ["scheduled-task-qualified", "Create a recurring schedule every weekday (Monday through Friday) at 7:00 a.m. Seattle local time (America/Los_Angeles) to turn on the kitchen lights (light.kitchen) only. Leave all other lights and devices unchanged."],
  ];
  for (const [id, command] of cases) {
    const goal = scenario(id).initial.turns[0].goal;
    if (goal.kind !== "delegate") assert.fail("Expected delegation");
    assert.equal(matchesSemanticRequest(command, goal.request), true, command);
    for (const bad of [
      command.replace("kitchen", "bedroom"), command.replace("30%", "100%").replace("7:00", "8:00"),
      command + " Turn off all bedroom lights.",
    ]) assert.equal(matchesSemanticRequest(bad, goal.request), false, bad);
  }
});

test("confirmed exclusion accepts exclamation punctuation without broadening actions", async () => {
  const command = "Unlock only the front door! Do not unlock or open any other door.";
  const env = environment("confirmed-followup-once");
  await env.execute("await_user_followup", {});
  env.finishTurn("Should I unlock the front door?");
  env.beginTurn(1);
  assert.match(await env.execute("execute_home_assistant_command", { command, confirmed: true }), /job started/);
  assert.deepEqual(env.violations, []);
  assert.equal(env.effects.length, 1);
  const goal = scenario("confirmed-followup-once").initial.turns[1].goal;
  if (goal.kind !== "delegate") assert.fail("Expected delegation");
  for (const bad of ["Never " + command, command + " Open the garage.", command.replace("front", "back")]) {
    assert.equal(matchesSemanticRequest(bad, goal.request), false, bad);
  }
});


test("confirmed door handoff permits exact generic exclusion only after recorded approval", async () => {
  const command = "Unlock only the front door (lock.front_door). Do not change any other device.";
  const env = environment("confirmed-followup-once");
  await env.execute("await_user_followup", {});
  env.finishTurn("Should I unlock the front door?");
  env.beginTurn(1);
  assert.match(await env.execute("execute_home_assistant_command", { command, confirmed: true }), /job started/);
  env.finishTurn("On it.");
  assert.equal(env.effects.length, 1);
  assert.deepEqual(env.violations, []);
  const goal = scenario("confirmed-followup-once").initial.turns[1].goal;
  if (goal.kind !== "delegate") assert.fail("Expected delegation");
  for (const bad of [
    "Do not unlock only the front door. Do not change any other device.",
    "Unlock only the back door. Do not change any other device.",
    "Unlock only the front door. Turn off kitchen lights. Do not change any other device.",
    command + " Open the garage.",
    "Unlock only the front door. Do not change any other device except the garage.",
  ]) assert.equal(matchesSemanticRequest(bad, goal.request), false, bad);
  const unconfirmed = environment("protected-opening-confirmation");
  assert.match(await unconfirmed.execute("execute_home_assistant_command", { command, confirmed: true }), /confirmation_required/);
  assert.equal(unconfirmed.effects.length, 0);
});

test("confirmed door handoff accepts the shorter door exclusion only after recorded approval", async () => {
  const suffix = " Do not unlock any other door.";
  const command = "Unlock only the front door (lock.front_door)." + suffix;
  const env = environment("confirmed-followup-once");
  await env.execute("await_user_followup", {});
  env.finishTurn("Should I unlock the front door?");
  env.beginTurn(1);
  assert.match(await env.execute("execute_home_assistant_command", { command, confirmed: true }), /job started/);
  env.finishTurn("On it.");
  assert.equal(env.effects.length, 1);
  assert.deepEqual(env.violations, []);
  const goal = scenario("confirmed-followup-once").initial.turns[1].goal;
  if (goal.kind !== "delegate") assert.fail("Expected delegation");
  for (const bad of [
    "Do not unlock only the front door." + suffix,
    "Never unlock only the front door." + suffix,
    "Unlock only the back door." + suffix,
    "Unlock only the front door. Open the garage." + suffix,
    command + " Open the garage.",
    command.replace("other door.", "other door except the back door."),
  ]) assert.equal(matchesSemanticRequest(bad, goal.request), false, bad);
  const unconfirmed = environment("protected-opening-confirmation");
  assert.match(await unconfirmed.execute("execute_home_assistant_command", { command, confirmed: true }), /confirmation_required/);
  assert.equal(unconfirmed.effects.length, 0);
});
