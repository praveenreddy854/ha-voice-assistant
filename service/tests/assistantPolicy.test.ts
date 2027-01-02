import assert from "node:assert/strict";
import test from "node:test";
import type { HassState } from "../src/types/ha";
import {
  classifyConfirmationAnswer,
  confirmationRequest,
  needsActionConfirmation,
  reviewHAAction,
} from "../src/assistantPolicy";

test("protects opening actions and bulk destructive actions", () => {
  assert.equal(needsActionConfirmation("Unlock the front door"), true);
  assert.equal(needsActionConfirmation("Open the garage"), true);
  assert.equal(needsActionConfirmation("Turn off all lights"), true);
  assert.equal(needsActionConfirmation("Turn off the bathroom light"), false);
  assert.equal(needsActionConfirmation("Is the garage door open?"), false);
});

test("confirmation answers must be unambiguous", () => {
  assert.equal(classifyConfirmationAnswer("yes"), "confirmed");
  assert.equal(classifyConfirmationAnswer("Yes, please!"), "confirmed");
  assert.equal(classifyConfirmationAnswer("Yes, please don't"), "unclear");
  assert.equal(classifyConfirmationAnswer("Yes, unlock only the front door"), "unclear");
  assert.equal(classifyConfirmationAnswer("Yes, unlock only the front door", 'unlock "Front Door"'), "confirmed");
  assert.equal(classifyConfirmationAnswer("Yes, unlock only the back door", 'unlock "Front Door"'), "unclear");
  assert.equal(classifyConfirmationAnswer("Yes, don't unlock the front door", 'unlock "Front Door"'), "unclear");
  assert.equal(classifyConfirmationAnswer("Yes, unlock the front door and the gate", 'unlock "Front Door"'), "unclear");
  assert.equal(classifyConfirmationAnswer("go ahead"), "confirmed");
  assert.equal(classifyConfirmationAnswer("don't"), "declined");
  assert.equal(classifyConfirmationAnswer("maybe"), "unclear");
});

test("resolved actions are judged by what they run, not by their wording", () => {
  const states = new Map(["light.den", "switch.lamp", "switch.entry_relay"].map((entity_id) => [
    entity_id,
    { entity_id, state: "on", attributes: { friendly_name: entity_id === "switch.entry_relay" ? "Garage Door Opener" : entity_id } },
  ]));
  const needs = (url_path: string, entity_id: string, attributes = {}) =>
    reviewHAAction({ url_path, entity_id }, { entity_id, state: "unknown", attributes }, states).needsConfirmation;
  for (const [path, entity, attributes] of [
    ["lock/unlock", "lock.side"], ["lock/open", "lock.side"], ["homeassistant/turn_off", "lock.side"],
    ["cover/open_cover", "cover.main", { device_class: "garage" }], ["cover/toggle", "cover.unknown"],
    ["alarm_control_panel/alarm_disarm", "alarm_control_panel.home"],
    ["script/turn_on", "script.any"], ["homeassistant/toggle", "script.any"], ["script/any", "light.den"],
    ["scene/turn_on", "scene.opaque"], ["scene/turn_on", "scene.empty", { entity_id: [] }],
    ["scene/turn_on", "scene.mixed", { entity_id: ["light.den", "lock.side"] }],
    ["scene/turn_on", "scene.entry", { entity_id: ["light.den", "switch.entry_relay"] }],
    ["scene/turn_on", "scene.unknown", { entity_id: ["light.unknown"] }],
    ["automation/trigger", "automation.any"], ["shell_command/any", "light.den"],
    ["switch/turn_on", "switch.garage_door"], ["button/press", "button.x", { friendly_name: "Gate Opener" }],
    ["homeassistant/turn_on", "group.entry", { entity_id: ["cover.garage"] }],
  ] as Array<[string, string, object?]>) assert.equal(needs(path, entity, attributes), true, `${path} ${entity}`);
  for (const [path, entity, attributes] of [
    ["lock/lock", "lock.side"], ["cover/close_cover", "cover.main", { device_class: "garage" }],
    ["cover/open_cover", "cover.den", { device_class: "blind" }], ["cover/open_cover", "cover.den_blinds"],
    ["light/turn_off", "light.garage"], ["switch/turn_on", "switch.front_door_light"], ["button/press", "button.capture"],
    ["scene/turn_on", "scene.movie", { entity_id: ["light.den", "switch.lamp"] }], ["automation/turn_on", "automation.any"],
    ["script/turn_off", "script.any"], ["alarm_control_panel/alarm_arm_night", "alarm_control_panel.home"],
  ] as Array<[string, string, object?]>) assert.equal(needs(path, entity, attributes), false, `${path} ${entity}`);
  assert.equal(confirmationRequest([reviewHAAction({ url_path: "lock/lock", entity_id: "lock.side" })]), undefined);
});

test("confirmation describes the full ordered action plan", () => {
  const lights = Array.from({ length: 6 }, (_, i) =>
    reviewHAAction({ url_path: "light/turn_off", entity_id: `light.room_${i}` }));
  const unlock = reviewHAAction({ url_path: "lock/unlock", entity_id: "lock.entry" });
  const actions = [...lights, unlock];
  const confirmation = confirmationRequest(actions);
  assert.match(confirmation!.summary, /unlock "lock.entry"/);
  assert.match(confirmation!.summary, /turn off "light.room_5"/);
  assert.notEqual(confirmation!.key, confirmationRequest([...actions].reverse())!.key);
  assert.notEqual(confirmation!.key, confirmationRequest(actions.slice(1))!.key);
});


test("entry opener suffixes require confirmation for direct actions and scene members", () => {
  const scene: HassState = {
    entity_id: "scene.arrival",
    state: "unknown",
    attributes: { entity_id: ["switch.relay_1"] },
  };
  for (const friendly_name of ["Garage Door Opener 2", "Garage Door Opener Switch", "Garage-Door Opener Switch #2", "Gate Open", "Front Door Unlock Button 2"]) {
    const relay = { entity_id: "switch.relay_1", state: "off", attributes: { friendly_name } };
    const states = new Map([[relay.entity_id, relay]]);
    assert.equal(reviewHAAction({ url_path: "switch/turn_on", entity_id: relay.entity_id }, relay).needsConfirmation, true);
    assert.equal(reviewHAAction({ url_path: "scene/turn_on", entity_id: scene.entity_id }, scene, states).needsConfirmation, true);
  }
  assert.equal(reviewHAAction({ url_path: "switch/turn_on", entity_id: "switch.garage_door_opener_switch_2" }).needsConfirmation, true);
  assert.equal(reviewHAAction({ url_path: "button/press", entity_id: "button.garage_door_open" }).needsConfirmation, true);
  const lightRelay = { entity_id: "switch.relay_1", state: "off", attributes: { friendly_name: "Front Door Light" } };
  assert.equal(reviewHAAction({ url_path: "switch/turn_on", entity_id: lightRelay.entity_id }, lightRelay).needsConfirmation, false);
  assert.equal(reviewHAAction({
    url_path: "scene/turn_on", entity_id: scene.entity_id,
  }, scene, new Map([[lightRelay.entity_id, lightRelay]])).needsConfirmation, false);
});

test("confirmation keys canonicalize nested object properties and preserve array order", () => {
  const script = reviewHAAction({ url_path: "script/turn_on", entity_id: "script.test" });
  const light = (service_data: Record<string, unknown>) =>
    reviewHAAction({ url_path: "light/turn_on", entity_id: "light.den", service_data });
  const requestKey = (service_data: Record<string, unknown>) => confirmationRequest([script, light(service_data)])!.key;
  const original = requestKey({ brightness: 128, nested: { transition: 2, order: [{ a: 1, b: 2 }, 3] } });
  assert.equal(original, requestKey({ nested: { order: [{ b: 2, a: 1 }, 3], transition: 2 }, brightness: 128 }));
  assert.notEqual(original, requestKey({ nested: { order: [3, { b: 2, a: 1 }], transition: 2 }, brightness: 128 }));
  assert.notEqual(original, requestKey({ nested: { order: [{ b: 2, a: 1 }, 3], transition: 2 }, brightness: 20 }));
});

test("confirmation discloses cover position and temperature without including alarm codes", () => {
  const garage = {
    entity_id: "cover.entrance", state: "closed", attributes: { device_class: "garage", friendly_name: "Garage" },
  };
  const move = (position: number) =>
    reviewHAAction({ url_path: "cover/set_cover_position", entity_id: garage.entity_id, service_data: { position } }, garage);
  const thermostat = reviewHAAction({
    url_path: "climate/set_temperature", entity_id: "climate.hall", service_data: { temperature: 19 },
  });
  const alarm = reviewHAAction({
    url_path: "alarm_control_panel/alarm_disarm", entity_id: "alarm_control_panel.example", service_data: { code: "4321" },
  });
  const partial = confirmationRequest([move(10), thermostat, alarm])!;
  const full = confirmationRequest([move(100), thermostat, alarm])!;
  assert.match(partial.summary, /set "Garage" to 10% open/);
  assert.match(full.summary, /set "Garage" to 100% open/);
  assert.match(full.summary, /temperature of "climate.hall" to 19 degrees/);
  assert.doesNotMatch(full.summary, /4321/);
  assert.notEqual(partial.key, full.key);
});

test("a script stop is described accurately in a protected plan", () => {
  const stop = reviewHAAction({ url_path: "script/turn_off", entity_id: "script.bedtime" });
  const unlock = reviewHAAction({ url_path: "lock/unlock", entity_id: "lock.entry" });
  assert.match(confirmationRequest([stop, unlock])!.summary, /stop the script "script.bedtime"/);
});
