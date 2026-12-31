import assert from "node:assert/strict";
import test, { before } from "node:test";
import axios from "axios";
import { MockLanguageModelV4 } from "ai/test";
import type { ToolExecutionContext } from "../src/agents/tv/tools/types";

let executeTool: typeof import("../src/agents/tv/tools").executeTool;
before(async () => {
  process.env.AZURE_OPENAI_RESOURCE_NAME_EUS = "test-resource";
  process.env.AZURE_OPENAI_API_KEY_EUS = "test-key";
  process.env.HOME_ASSISTANT_URL = "http://ha.invalid";
  process.env.HOME_ASSISTANT_TOKEN = "test-token";
  process.env.HOME_ASSISTANT_DEVICES = "";
  process.env.TV_DEFAULT_WAIT_MS = "250";
  executeTool = (await import("../src/agents/tv/tools")).executeTool;
});

function context(): ToolExecutionContext {
  return { homeAssistantUrl: "http://ha.invalid", homeAssistantToken: "test-token", targetResolution: { unresolvedDeviceNames: new Set() } };
}
const state = (entity_id: string) => ({ entity_id, state: "on", attributes: {} });
const read = (name: string, ctx: ToolExecutionContext) => executeTool("get_device_state", { device_name: name, reason: "Resolve the requested target" }, ctx);

test("a missing TV lookup blocks alternate commands even after successful alternate/all-device reads", async t => {
  t.mock.method(axios, "get", async () => ({ status: 200, data: [state("remote.example_tv_2"), state("media_player.example_tv_2")] }));
  const post = t.mock.method(axios, "post", async () => { throw new Error("No write expected"); });
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("No state preflight expected"); });
  const ctx = context();
  const missing = await read("missing_tv", ctx);
  assert.equal(missing.toolSuccess, false);
  assert.match(missing.observation, /clarif/i);
  await read("example_tv_2", ctx);
  await executeTool("get_device_state", { reason: "Inspect inventory" }, ctx);
  for (const [tool, args] of [
    ["click_power_button", { remote_entity_id: "remote.example_tv_2", desired_state: "on", reason: "Wake" }],
    ["launch_app", { media_player_entity_id: "media_player.example_tv_2", app_name: "YouTube", reason: "Open" }],
    ["navigate", { remote_entity_id: "remote.example_tv_2", direction: "down", count: 1, reason: "Select" }],
  ] as const) {
    const result = await executeTool(tool, args, ctx);
    assert.equal(result.toolSuccess, false);
    assert.match(result.observation, /target.*unresolved/i);
  }
  assert.equal(post.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("numbered alternates and related sensors do not resolve an absent exact TV", async t => {
  t.mock.method(axios, "get", async () => ({ status: 200, data: [state("remote.example_tv_2"), state("media_player.example_tv_2"), state("sensor.example_tv_power")] }));
  const result = await read("example_tv", context());
  assert.equal(result.toolSuccess, false);
});

test("a fresh exact lookup clears only its own unresolved name and keeps related sensors", async t => {
  let available = false;
  t.mock.method(axios, "get", async () => ({ status: 200, data: available ? [state("remote.example_tv"), state("sensor.example_tv_power")] : [] }));
  const ctx = context();
  await read("example_tv", ctx);
  await read("other_tv", ctx);
  available = true;
  const result = await read("example_tv", ctx);
  assert.equal(result.toolSuccess, true);
  assert.match(result.observation, /sensor.example_tv_power/);
  assert.deepEqual([...ctx.targetResolution!.unresolvedDeviceNames], ["other_tv"]);
  assert.equal(context().targetResolution!.unresolvedDeviceNames.size, 0);
});

test("TV lookup blocks survive SDK screenshot continuations and remain isolated to their session", async t => {
  t.mock.method(axios, "get", async () => ({ status: 200, data: [state("remote.example_tv_2")] }));
  const post = t.mock.method(axios, "post", async () => { throw new Error("No write expected"); });
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("No state preflight expected"); });
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const { tvAgentDefinition } = await import("../src/agents/tv/definition");
  const call = (toolCallId: string, toolName: string, input: Record<string, unknown> = {}): Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>> => ({
    content: [{ type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls", raw: undefined },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }, warnings: [],
  });
  const model = new MockLanguageModelV4({ doGenerate: [
    call("missing", "get_device_state", { device_name: "missing_tv", reason: "Resolve" }),
    call("screen", "get_latest_screenshot", { reason: "Inspect" }),
    call("alternate", "click_power_button", { remote_entity_id: "remote.example_tv_2", desired_state: "on", reason: "Try alternate" }),
    call("finish", "complete_task", { success: false, message: "Please clarify the TV. No command was sent." }),
  ] });
  const loop = createAgentLoop({ systemPrompt: "Test", model: "test", tools: tvAgentDefinition.tools, maxIterations: 6 }, () => model);
  const session = loop.createSession("Turn on missing_tv");
  assert.equal((await loop.run(session.id)).type, "tool_calls");
  const result = await loop.submitToolResults(session.id, [{ toolCallId: "screen", toolName: "get_latest_screenshot", result: "No image available" }]);
  assert.equal(result.type, "complete");
  assert.equal(result.success, false);
  assert.equal(post.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(JSON.stringify(model.doGenerateCalls.at(-1)?.prompt).includes("Target remains unresolved"));
  assert.equal(loop.createSession("New user clarification").toolState.size, 0);
  loop.deleteSession(session.id);
});

test("exact target recovery permits commands while a different session stays blocked", async t => {
  let available = false;
  t.mock.method(axios, "get", async () => ({ status: 200, data: available ? [state("remote.example_tv")] : [] }));
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(state("remote.example_tv"))));
  const post = t.mock.method(axios, "post", async () => ({ status: 200, data: [] }));
  const blocked = context(), recovered = context();
  await read("missing_tv", blocked);
  await read("example_tv", recovered);
  available = true;
  await read("example_tv", recovered);
  const args = { remote_entity_id: "remote.example_tv", desired_state: "on" as const, reason: "Wake the exact target" };
  assert.equal((await executeTool("click_power_button", args, recovered)).toolSuccess, true);
  assert.equal((await executeTool("click_power_button", args, blocked)).toolSuccess, false);
  assert.equal(post.mock.callCount(), 1);
});

test("a rejected inventory request keeps the named TV unresolved until its own lookup succeeds", async t => {
  let online = false;
  t.mock.method(axios, "get", async () => {
    if (!online) throw new Error("Home Assistant unavailable");
    return { status: 200, data: [state("remote.example_tv"), state("remote.example_tv_2")] };
  });
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(state("remote.example_tv"))));
  const post = t.mock.method(axios, "post", async () => ({ status: 200, data: [] }));
  const ctx = context();
  const failed = await read("example_tv", ctx).catch(() => undefined);
  assert.notEqual(failed?.toolSuccess, true);
  online = true;
  assert.equal((await read("example_tv_2", ctx)).toolSuccess, true);
  const press = (remote_entity_id: string) => executeTool("click_power_button", { remote_entity_id, desired_state: "on", reason: "Wake" }, ctx);
  const blocked = await press("remote.example_tv_2");
  assert.equal(blocked.toolSuccess, false);
  assert.match(blocked.observation, /target.*unresolved/i);
  assert.equal(post.mock.callCount(), 0);
  assert.equal((await read("example_tv", ctx)).toolSuccess, true);
  assert.equal((await press("remote.example_tv")).toolSuccess, true);
});

test("a remote or media-player entity ID resolves the same target as its bare name", async t => {
  t.mock.method(axios, "get", async () => ({ status: 200, data: [state("remote.example_tv"), state("media_player.example_tv")] }));
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(state("remote.example_tv"))));
  t.mock.method(axios, "post", async () => ({ status: 200, data: [] }));
  for (const name of ["remote.example_tv", "media_player.example_tv"]) {
    const ctx = context();
    assert.equal((await read(name, ctx)).toolSuccess, true);
    assert.equal(ctx.targetResolution!.unresolvedDeviceNames.size, 0);
    const wake = await executeTool("click_power_button", { remote_entity_id: "remote.example_tv", desired_state: "on", reason: "Wake" }, ctx);
    assert.equal(wake.toolSuccess, true);
  }
});

test("an entity ID for an absent TV stays unresolved until that TV is found", async t => {
  let available = false;
  t.mock.method(axios, "get", async () => ({ status: 200, data: [state("remote.example_tv_2"), ...(available ? [state("remote.example_tv")] : [])] }));
  const ctx = context();
  assert.equal((await read("remote.example_tv", ctx)).toolSuccess, false);
  await read("remote.example_tv_2", ctx);
  assert.equal(ctx.targetResolution!.unresolvedDeviceNames.size, 1);
  available = true;
  assert.equal((await read("example_tv", ctx)).toolSuccess, true);
  assert.equal(ctx.targetResolution!.unresolvedDeviceNames.size, 0);
});
