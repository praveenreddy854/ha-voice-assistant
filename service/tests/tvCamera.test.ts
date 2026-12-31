import assert from "node:assert/strict";
import test, { before } from "node:test";
import axios from "axios";
import { configureTestProviders } from "./helpers/agentFixtures";

let executeTool: typeof import("../src/agents/tv/tools").executeTool;
before(async () => {
  configureTestProviders();
  process.env.HOME_ASSISTANT_DEVICES = "select.den_ptz_preset";
  executeTool = (await import("../src/agents/tv/tools")).executeTool;
});

const preset = { entity_id: "select.den_ptz_preset", state: "unknown", attributes: { options: ["0", "1"] } };
const context = () => ({ homeAssistantUrl: "http://ha.invalid", homeAssistantToken: "test-token" });
const adjust = () => executeTool("adjust_camera", { request: "Move the den camera to preset 0", reason: "TV is out of view" }, context());
const plan = (value: unknown) => async () => Response.json({
  id: "response", created_at: 1, model: "test-model",
  output: [{ type: "message", role: "assistant", id: "message", content: [{ type: "output_text", text: JSON.stringify(value), annotations: [] }] }],
  usage: { input_tokens: 1, output_tokens: 1 },
});

test("the TV agent can move the screenshot camera but must still verify framing", async t => {
  t.mock.method(axios, "get", async () => ({ status: 200, data: [preset] }));
  const post = t.mock.method(axios, "post", async () => ({ status: 200, data: [] }));
  t.mock.method(globalThis, "fetch", plan({ url_path: "select/select_option", entity_id: preset.entity_id, service_data: { option: "0" } }));
  const result = await adjust();
  assert.equal(result.toolSuccess, true, result.observation);
  assert.match(result.observation, /not verified.*get_latest_screenshot/i);
  assert.equal(post.mock.callCount(), 1);
  assert.deepEqual(post.mock.calls[0].arguments.slice(0, 2), [
    "http://ha.invalid/api/services/select/select_option", { entity_id: preset.entity_id, option: "0" },
  ]);
});

test("an unavailable camera control reports failure without sending a request", async t => {
  t.mock.method(axios, "get", async () => ({ status: 200, data: [preset] }));
  const post = t.mock.method(axios, "post", async () => ({ status: 200, data: [] }));
  t.mock.method(globalThis, "fetch", plan({ error: "no_match" }));
  const result = await adjust();
  assert.equal(result.toolSuccess, false);
  assert.match(result.observation, /get_latest_screenshot/);
  assert.equal(post.mock.callCount(), 0);
});
