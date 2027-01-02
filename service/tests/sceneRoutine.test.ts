import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test, { type TestContext } from "node:test";
import axios from "axios";
import express from "express";
import { confirmationRequest, type HAAuthorizer } from "../src/assistantPolicy";
import type { HassState } from "../src/types/ha";
import { configureTestProviders, messageText, readModelRequest, toolResponse } from "./helpers/agentFixtures";

configureTestProviders();
const state = (entity_id: string, friendly_name: string, attributes = {}, value = "unknown"): HassState =>
  ({ entity_id, state: value, attributes: { friendly_name, ...attributes } });
const HOME = [
  state("scene.movie_time", "Movie Time", { entity_id: ["light.den", "media_player.den"] }),
  state("scene.away", "Away", { entity_id: ["light.den", "cover.garage"] }),
  state("scene.cloud", "Cloud"),
  state("scene.offline", "Offline", { entity_id: ["light.den"] }, "unavailable"),
  state("script.bedtime", "Bedtime", {}, "off"),
  state("media_player.den", "Den Player", {}, "idle"),
  state("light.den", "Den Light", {}, "on"),
  state("light.hall", "Hall Light", {}, "on"),
  state("lock.front_door", "Front Door", {}, "unlocked"),
  state("climate.home", "Thermostat", {}, "heat"),
];
const GOOD_NIGHT = [
  { url_path: "light/turn_off", entity_id: "light.den" },
  { url_path: "light/turn_off", entity_id: "light.hall" },
  { url_path: "lock/lock", entity_id: "lock.front_door" },
  { url_path: "climate/set_temperature", entity_id: "climate.home", service_data: { temperature: 18 } },
];
const ACTIONS = ["turn off the den light", "turn off the hall light", "lock the front door", "set the thermostat to 18"];
const allow: HAAuthorizer = async () => undefined;
const neverAsk: HAAuthorizer = async (actions) => {
  assert.ok(actions.every((action) => !action.needsConfirmation), "routine actions must not ask");
  return undefined;
};
const refuse: HAAuthorizer = async (actions) =>
  actions.some((action) => action.needsConfirmation) ? "Please confirm: should I do this?" : undefined;

type Step = [name: string, args: unknown];
/** Mock both models and Home Assistant; the agent loop, tools, policy and executor are real. */
async function fixture(t: TestContext, options: {
  steps: Step[]; plan?: unknown; home?: HassState[]; fail?: string[];
}) {
  const home = options.home ?? HOME;
  process.env.HOME_ASSISTANT_DEVICES = home.map((item) => item.entity_id).join(",");
  const posts: string[] = [];
  const prompts: string[] = [];
  const steps = [...options.steps];
  t.mock.method(console, "log", () => undefined);
  t.mock.method(console, "error", () => undefined);
  t.mock.method(axios, "get", async (url: string) => ({
    status: 200,
    data: url.endsWith("/api/states") ? home : home.find((item) => url.endsWith(item.entity_id)),
  }));
  t.mock.method(axios, "post", async (url: string, body: { entity_id: string }) => {
    posts.push(`${url.split("/api/services/")[1]} ${body.entity_id}`);
    if (options.fail?.includes(body.entity_id)) throw new Error("Synthetic failure");
    return { status: 200, data: [] };
  });
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const request = readModelRequest(url, init) as ReturnType<typeof readModelRequest> & { tools?: unknown[] };
    if (!request.tools) return Response.json({
      id: "plan", created_at: 1, model: "test-model",
      output: [{ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(options.plan), annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    prompts.push(messageText(request, "system"));
    const [name, args] = steps.shift() ?? assert.fail("unexpected model step");
    return toolResponse(name, args, `step-${steps.length}`);
  });
  await import("../src/agents/scene-routine");
  const { executeSceneRoutineCapability } = await import("../src/assistantCapabilities");
  return { posts, prompts, run: (prompt: string, authorize = refuse) => executeSceneRoutineCapability(prompt, { authorize }) };
}
const done = (success = true, message = "All devices are off and locked."): Step => ["complete_task", { success, message }];
const list: Step = ["list_scenes_and_scripts", {}];
const activate = (entityId: string): Step => ["activate_scene_or_script", { entityId }];

test("the agent is registered, listed by the API and uses its prompt file", async (t) => {
  const f = await fixture(t, { steps: [done(true, "You have Movie Time.")] });
  const { agentRouter } = await import("../src/agents/router");
  const server = express().use(agentRouter).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise<void>((resolve) => server.once("listening", resolve));
  // The model mock replaces fetch, so read the local route directly.
  const http = await import("node:http");
  const body = await new Promise<string>((resolve, reject) => {
    http.get({ port: (server.address() as AddressInfo).port, path: "/api/agent/list" }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += chunk; }).on("end", () => resolve(text));
    }).on("error", reject);
  });
  assert.ok(JSON.parse(body).agents.includes("scene_routine"));
  assert.match(fs.readFileSync(path.join(__dirname, "../src/index.ts"), "utf8"), /import "\.\/agents\/scene-routine";/);
  await f.run("What scenes do I have?");
  assert.ok(f.prompts[0].startsWith(fs.readFileSync(path.join(__dirname, "../src/prompts/SCENEROUTINE.md"), "utf8")));
});

test("listing returns only real scenes and scripts and activates nothing", async (t) => {
  const f = await fixture(t, { steps: [list, done(true, "You have Movie Time and Bedtime.")] });
  const { executeSceneRoutineTool } = await import("../src/agents/scene-routine/tools");
  const { items } = await executeSceneRoutineTool("list_scenes_and_scripts", {});
  assert.deepEqual(items?.map((item) => item.entityId), ["scene.movie_time", "scene.away", "scene.cloud", "scene.offline", "script.bedtime"]);
  assert.equal(items?.find((item) => item.entityId === "scene.offline")?.available, false);
  assert.deepEqual(await f.run("What scenes do I have?"), { success: true, message: "You have Movie Time and Bedtime." });
  assert.deepEqual(f.posts, []);
});

test("a scene phrase activates once and reports acceptance instead of the model's claim", async (t) => {
  const f = await fixture(t, { steps: [list, activate("scene.movie_time"), activate("scene.movie_time"), done()] });
  const result = await f.run("Movie time", neverAsk);
  assert.deepEqual(f.posts, ["scene/turn_on scene.movie_time"]);
  assert.equal(result.success, true);
  assert.match(result.message, /accepted the scene "Movie Time"; resulting device states have not been verified/);
  assert.doesNotMatch(result.message, /locked/);
});

test("good night runs a multi-device routine through the HA executor", async (t) => {
  const f = await fixture(t, { steps: [list, ["run_routine", { actions: ACTIONS }], done()], plan: GOOD_NIGHT });
  const result = await f.run("Good night", neverAsk);
  assert.deepEqual(f.posts, [
    "light/turn_off light.den", "light/turn_off light.hall", "lock/lock lock.front_door", "climate/set_temperature climate.home",
  ]);
  assert.equal(result.success, true);
  assert.match(result.message, /accepted 4 requests; device effects have not been verified/);
});

test("a failed device does not stop the rest, and the failure is reported", async (t) => {
  const f = await fixture(t, {
    steps: [list, ["run_routine", { actions: ACTIONS }], done()], plan: GOOD_NIGHT, fail: ["light.hall"],
  });
  const result = await f.run("Good night", neverAsk);
  assert.equal(f.posts.length, 4, "the door is still locked after a light fails");
  assert.equal(result.success, false);
  assert.match(result.message, /accepted 3 of 4 requests.*Failed: light\/turn_off light\.hall: .*Synthetic failure/);
});

test("steps after a wait stop when an earlier step fails", async (t) => {
  const wait = { url_path: "internal/wait", entity_id: "__internal_wait__", service_data: { duration_ms: 1 } };
  const f = await fixture(t, {
    steps: [["run_routine", { actions: ACTIONS.slice(0, 2) }], done()],
    plan: [GOOD_NIGHT[0], wait, GOOD_NIGHT[1]], fail: ["light.den"],
  });
  const result = await f.run("Good night", neverAsk);
  assert.deepEqual(f.posts, ["light/turn_off light.den"]);
  assert.match(result.message, /Step 1 failed.*2 remaining commands skipped/);
});

test("no match, invented, unavailable and rejected activations are not reported as success", async (t) => {
  await t.test("no match", async (t) => {
    const message = "I found no matching scene or routine. What should it do?";
    const f = await fixture(t, { steps: [list, done(false, message)] });
    assert.deepEqual(await f.run("Party time"), { success: false, message });
    assert.deepEqual(f.posts, []);
  });
  for (const [entityId, reason] of [["scene.invented", /has no scene\.invented/], ["scene.offline", /unavailable/]] as const) {
    await t.test(entityId, async (t) => {
      const f = await fixture(t, { steps: [activate(entityId), done()] });
      const { executeSceneRoutineTool } = await import("../src/agents/scene-routine/tools");
      const { withSceneRoutineRun } = await import("../src/agents/scene-routine/run");
      const direct = await withSceneRoutineRun({ request: "x", authorize: allow, attempted: false, outcomes: [] },
        () => executeSceneRoutineTool("activate_scene_or_script", { entityId }));
      assert.match(direct.message, reason);
      const result = await f.run("x", allow);
      assert.equal(result.success, false);
      assert.match(result.message, reason);
      assert.deepEqual(f.posts, []);
    });
  }
  await t.test("Home Assistant rejects the request", async (t) => {
    const f = await fixture(t, { steps: [activate("scene.movie_time"), done()], fail: ["scene.movie_time"] });
    const result = await f.run("Movie time");
    assert.equal(result.success, false);
    assert.match(result.message, /"Movie Time" failed/);
  });
});

test("identically named entries need the user to choose", async (t) => {
  const home = [state("scene.relax", "Relax", { entity_id: ["light.den"] }), state("script.relax", "Relax", {}, "off")];
  await t.test("ambiguous", async (t) => {
    const f = await fixture(t, { home, steps: [activate("scene.relax"), done()] });
    const result = await f.run("Relax", allow);
    assert.equal(result.success, false);
    assert.match(result.message, /scene.relax, script.relax.*Which one should I activate\?$/);
    assert.deepEqual(f.posts, []);
  });
  await t.test("specified", async (t) => {
    const f = await fixture(t, { home, steps: [activate("scene.relax"), done()] });
    assert.equal((await f.run("Activate the relax scene", allow)).success, true);
    assert.deepEqual(f.posts, ["scene/turn_on scene.relax"]);
  });
});

test("a named scene ID must match the complete ID of the selected duplicate", async (t) => {
  const home = [state("scene.relax", "Relax"), state("scene.relax_2", "Relax")];
  const f = await fixture(t, { home, steps: [activate("scene.relax"), done(), activate("scene.relax_2"), done()] });
  assert.equal((await f.run("Activate scene.relax_2", allow)).success, false);
  assert.deepEqual(f.posts, []);
  assert.equal((await f.run("Activate scene.relax_2.", allow)).success, true);
  assert.deepEqual(f.posts, ["scene/turn_on scene.relax_2"]);
});

test("scripts and scenes with protected or hidden contents need confirmation", async (t) => {
  for (const entityId of ["script.bedtime", "scene.away", "scene.cloud"]) await t.test(entityId, async (t) => {
    const f = await fixture(t, { steps: [activate(entityId), done()] });
    const refused = await f.run("Good night");
    assert.deepEqual(refused, { success: false, message: "Please confirm: should I do this?" });
    assert.deepEqual(f.posts, []);
  });
  await t.test("confirmed", async (t) => {
    const f = await fixture(t, { steps: [activate("script.bedtime"), done()] });
    assert.equal((await f.run("Bedtime", allow)).success, true);
    assert.deepEqual(f.posts, ["script/turn_on script.bedtime"]);
  });
});

test("a routine with a protected step sends nothing before confirmation", async (t) => {
  const cases: Array<[string, unknown, string[]]> = [
    ["unlock", [GOOD_NIGHT[0], { url_path: "lock/unlock", entity_id: "lock.front_door" }], ["turn off the den light", "release the entrance"]],
    ["nested script", [GOOD_NIGHT[0], { url_path: "homeassistant/turn_on", entity_id: "script.bedtime" }], ["turn off the den light", "do bedtime"]],
    ["bulk wording", GOOD_NIGHT.slice(0, 2), ["turn off all lights"]],
  ];
  for (const [name, plan, actions] of cases) await t.test(name, async (t) => {
    const f = await fixture(t, { steps: [["run_routine", { actions }], done()], plan });
    const result = await f.run("Good night");
    assert.equal(result.success, false);
    assert.match(result.message, /Please confirm/);
    assert.deepEqual(f.posts, []);
  });
});

test("the direct HA command path cannot run a script unconfirmed", async (t) => {
  const f = await fixture(t, { steps: [], plan: { url_path: "script/turn_on", entity_id: "script.bedtime" } });
  const { executeHomeAssistantCapability } = await import("../src/assistantCapabilities");
  assert.equal((await executeHomeAssistantCapability("good night", { authorize: refuse })).success, false);
  assert.deepEqual(f.posts, []);
  assert.equal((await executeHomeAssistantCapability("good night", { authorize: allow })).success, true);
  assert.deepEqual(f.posts, ["script/turn_on script.bedtime"]);
});

test("named script services must agree with the script reviewed for confirmation", async (t) => {
  const { executeHomeAssistantCapability } = await import("../src/assistantCapabilities");
  await t.test("mismatched named service", async (t) => {
    const f = await fixture(t, {
      steps: [],
      plan: [GOOD_NIGHT[0], { url_path: "script/other", entity_id: "script.bedtime" }],
    });
    const result = await executeHomeAssistantCapability("good night", {
      authorize: async () => assert.fail("a mismatched plan must be rejected before review"),
    });
    assert.equal(result.success, false);
    assert.deepEqual(f.posts, []);
  });
  await t.test("matching named service", async (t) => {
    const f = await fixture(t, { steps: [], plan: { url_path: "script/bedtime", entity_id: "script.bedtime" } });
    assert.equal((await executeHomeAssistantCapability("good night", { authorize: refuse })).success, false);
    assert.deepEqual(f.posts, []);
    assert.equal((await executeHomeAssistantCapability("good night", { authorize: allow })).success, true);
    assert.deepEqual(f.posts, ["script/bedtime script.bedtime"]);
  });
});

test("tools refuse to act without a channel that can confirm", async (t) => {
  const f = await fixture(t, { steps: [] });
  const { executeSceneRoutineTool } = await import("../src/agents/scene-routine/tools");
  const result = await executeSceneRoutineTool("activate_scene_or_script", { entityId: "scene.movie_time" });
  assert.equal(result.success, false);
  assert.deepEqual(f.posts, []);
});


test("a scene or script and its extras are approved and dispatched as one plan", async (t) => {
  for (const entityId of ["scene.movie_time", "script.bedtime"]) await t.test(entityId, async (t) => {
    const step: Step = ["activate_scene_or_script", { entityId, actions: ["unlock the front door"] }];
    const plan = { url_path: "lock/unlock", entity_id: "lock.front_door" };
    const f = await fixture(t, { steps: [step, done(), step, step, done()], plan });
    const name = entityId.startsWith("scene") ? "Movie Time" : "Bedtime";
    const prompt = `Activate ${name} and unlock the front door`;
    let key: string | undefined;
    const blocked = await f.run(prompt, async (actions) => {
      const review = confirmationRequest(actions)!;
      key = review.key;
      assert.match(review.summary, new RegExp(name));
      assert.match(review.summary, /unlock "Front Door"/);
      return `Please confirm: should I ${review.summary}?`;
    });
    assert.equal(blocked.success, false);
    assert.deepEqual(f.posts, []);

    const allowed = await f.run(prompt, async (actions) => {
      assert.equal(confirmationRequest(actions)?.key, key);
      assert.deepEqual(f.posts, []);
      return undefined;
    });
    assert.equal(allowed.success, true);
    assert.deepEqual(f.posts, [`${entityId.split(".")[0]}/turn_on ${entityId}`, "lock/unlock lock.front_door"]);
  });
});

test("failed effect tool preparation cannot be turned into model success", async (t) => {
  const f = await fixture(t, { steps: [activate("scene.movie_time"), done()] });
  t.mock.method(axios, "get", async () => { throw new Error("Home Assistant unavailable"); });
  const result = await f.run("Movie time");
  assert.equal(result.success, false);
  assert.match(result.message, /could not prepare or complete/);
  assert.deepEqual(f.posts, []);
});
