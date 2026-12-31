import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { applySettings } from "../src/settings";

const settings = JSON.parse(readFileSync(path.join(__dirname, "../settings.json"), "utf8"));

test("settings fill unset variables without overriding the environment", () => {
  const env: NodeJS.ProcessEnv = { SET: "env", BLANK: "" };
  applySettings({ SET: "file", BLANK: "file", NUMBER: 5, FLAG: false }, env);
  assert.deepEqual(env, { SET: "env", BLANK: "", NUMBER: "5", FLAG: "false" });
});

test("tracked settings exclude credentials, account identifiers, device details and catalog-owned models", () => {
  for (const key of Object.keys(settings.env)) {
    assert.doesNotMatch(key, /KEY|TOKEN|SECRET|PASSWORD|USERNAME|ENDPOINT|RESOURCE_NAME|ACCOUNT|ADDRESS|URL|DEVICES|ENTITY_ID|MODEL/);
  }
  assert.doesNotMatch(JSON.stringify(settings), /apiKey|resourceName/i);
});
