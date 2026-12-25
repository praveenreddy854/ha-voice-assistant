import assert from "node:assert/strict";
import test, { before } from "node:test";
import axios from "axios";
import { configureTestProviders, readModelRequest, toolResponse } from "./helpers/agentFixtures";

let core: typeof import("../src/agents/core");
before(async () => {
  configureTestProviders();
  process.env.HOME_ASSISTANT_DEVICES = "";
  process.env.TV_AGENT_DEVICES = "example_tv_2";
  process.env.CAMERA_ON_DEVICE = "true";
  core = await import("../src/agents/core");
  const { tvAgentDefinition } = await import("../src/agents/tv/definition");
  core.registerAgent({ ...tvAgentDefinition, onComplete: undefined });
});

const image = { type: "screenshot", data: { base64: "c3ludGhldGlj", contentType: "image/jpeg" } };
const states = () => [
  { entity_id: "remote.example_tv_2", state: "on", attributes: {} },
  { entity_id: "media_player.example_tv_2", state: "standby", attributes: {} },
];

test("orchestrator screenshot processing cannot wake an alternate after failed target resolution", async t => {
  const get = t.mock.method(axios, "get", async () => ({ status: 200, data: states() }));
  const post = t.mock.method(axios, "post", async () => ({ status: 200, data: [] }));
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const request = readModelRequest(url, init);
    switch (++calls) {
      case 1: return toolResponse("get_device_state", { device_name: "missing_tv", reason: "Resolve requested TV" }, "missing");
      case 2: return toolResponse("get_latest_screenshot", { reason: "Inspect screen" }, "screen");
      case 3:
        assert.match(JSON.stringify(request), /Target remains unresolved/);
        return toolResponse("get_latest_screenshot", { reason: "Inspect again" }, "screen-again");
      default: return toolResponse("complete_task", { success: false, message: "Please clarify which TV." }, "done");
    }
  });
  let result = await core.runAgent({ agentType: "tv", userPrompt: "Turn on missing_tv" });
  assert.equal(result.status, "awaiting_external_input");
  const beforeScreenshot = get.mock.callCount();
  result = await core.runAgent({ agentType: "tv", sessionId: result.sessionId, externalInput: image });
  assert.equal(result.status, "awaiting_external_input");
  result = await core.runAgent({ agentType: "tv", sessionId: result.sessionId, externalInput: image });
  assert.equal(result.status, "completed");
  assert.equal(result.success, false);
  assert.equal(post.mock.callCount(), 0, "No wakeup command may bypass the unresolved target guard");
  assert.equal(get.mock.callCount(), beforeScreenshot, "Skip automatic device preflight while unresolved");
  assert.equal(core.getSession(result.sessionId), undefined);
});

test("a separate resolved session retains screenshot wake behavior", async t => {
  let awake = false;
  t.mock.method(axios, "get", async () => ({ status: 200, data: states().map(s => ({ ...s, state: awake ? "on" : s.state })) }));
  const post = t.mock.method(axios, "post", async (url: string, body: unknown) => {
    assert.equal(url, "http://ha.invalid/api/services/remote/send_command");
    assert.deepEqual(body, { entity_id: "remote.example_tv_2", command: "wakeup" });
    awake = true;
    return { status: 200, data: [] };
  });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const request = readModelRequest(url, init);
    if (++calls === 1) return toolResponse("get_device_state", { device_name: "example_tv_2", reason: "Resolve exact TV" }, "exact");
    if (calls === 2) return toolResponse("get_latest_screenshot", { reason: "Inspect screen" }, "screen");
    assert.match(JSON.stringify(request), /automatically re-awakened/);
    return toolResponse("complete_task", { success: false, message: "Need a fresh screenshot." }, "done");
  });
  const result = await core.runAgent({ agentType: "tv", userPrompt: "Inspect example_tv_2" });
  assert.equal(result.status, "awaiting_external_input");
  const completed = await core.runAgent({ agentType: "tv", sessionId: result.sessionId, externalInput: image });
  assert.equal(completed.status, "completed");
  assert.equal(post.mock.callCount(), 1);
});
