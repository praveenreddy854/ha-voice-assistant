import assert from "node:assert/strict";
import test from "node:test";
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
  assert.equal(classifyConfirmationAnswer("go ahead"), "confirmed");
  assert.equal(classifyConfirmationAnswer("don't"), "declined");
  assert.equal(classifyConfirmationAnswer("maybe"), "unclear");
});

test("resolved actions are judged by what they run, not by their wording", () => {
  const needs = (url_path: string, entity_id: string, attributes = {}) =>
    reviewHAAction({ url_path, entity_id }, { entity_id, state: "unknown", attributes }).needsConfirmation;
  for (const [path, entity, attributes] of [
    ["lock/unlock", "lock.side"], ["lock/open", "lock.side"], ["homeassistant/turn_off", "lock.side"],
    ["cover/open_cover", "cover.main", { device_class: "garage" }], ["cover/toggle", "cover.unknown"],
    ["alarm_control_panel/alarm_disarm", "alarm_control_panel.home"],
    ["script/turn_on", "script.any"], ["homeassistant/toggle", "script.any"], ["script/any", "light.den"],
    ["scene/turn_on", "scene.opaque"], ["scene/turn_on", "scene.empty", { entity_id: [] }],
    ["scene/turn_on", "scene.mixed", { entity_id: ["light.den", "lock.side"] }],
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
