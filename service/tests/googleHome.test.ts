import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import axios from "axios";
import express from "express";
import { configureTestProviders } from "./helpers/agentFixtures";

configureTestProviders();
const { loadGoogleHomeConfig } = require("../src/googleHome/config") as typeof import("../src/googleHome/config");
const { createGoogleHomeRouter } = require("../src/googleHome/router") as typeof import("../src/googleHome/router");

const LIGHT = "light.example_bathroom";
const SWITCH = "switch.example_fan";
const HIDDEN = "light.example_hidden";
const CLIENT_ID = "test-client";
const CLIENT_SECRET = "test-client-secret-0123456789-abcdef";
const PASSWORD = "test-owner-password";
const REDIRECT = "https://oauth-redirect.googleusercontent.com/r/test-project";
const SANDBOX_REDIRECT = "https://oauth-redirect-sandbox.googleusercontent.com/r/test-project";
const ENV = {
  GOOGLE_HOME_PROJECT_ID: "test-project",
  GOOGLE_HOME_CLIENT_ID: CLIENT_ID,
  GOOGLE_HOME_CLIENT_SECRET: CLIENT_SECRET,
  GOOGLE_HOME_OWNER_PASSWORD: PASSWORD,
  GOOGLE_HOME_ENTITY_IDS: `${LIGHT}, ${SWITCH}`,
  HOME_ASSISTANT_TOKEN: "test-token",
};

async function setup(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "google-home-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});

  const entities = new Map<string, { entity_id: string; state: string; attributes: Record<string, unknown> }>([
    [LIGHT, { entity_id: LIGHT, state: "off", attributes: { friendly_name: "Bathroom light" } }],
    [SWITCH, { entity_id: SWITCH, state: "on", attributes: { friendly_name: "Fan" } }],
    [HIDDEN, { entity_id: HIDDEN, state: "off", attributes: { friendly_name: "Hidden" } }],
  ]);
  const get = t.mock.method(axios, "get", async (url: string) => {
    const id = /\/api\/states\/(.+)$/.exec(url)?.[1];
    return { status: 200, data: id ? entities.get(id) : [...entities.values()] };
  });
  const post = t.mock.method(axios, "post", async (url: string, body: { entity_id: string }) => {
    entities.get(body.entity_id)!.state = url.endsWith("turn_on") ? "on" : "off";
    return { status: 200, data: [] };
  });

  const clock = { now: 1_000_000 };
  const config = { ...loadGoogleHomeConfig(ENV)!, grantFile: path.join(directory, "link", "grant.json") };
  /** Starting again with the same grant file models a service restart. */
  const start = async () => {
    const app = express();
    app.use("/google", createGoogleHomeRouter(config, () => clock.now));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/google`;

    const authorizeUrl = (overrides: Record<string, string> = {}) =>
      `${base}/authorize?${new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT, response_type: "code", state: "a b&c=d", ...overrides,
      })}`;
    const login = (password = PASSWORD, overrides: Record<string, string> = {}) =>
      fetch(authorizeUrl(overrides), {
        method: "POST", redirect: "manual", body: new URLSearchParams({ password }),
      });
    const code = async (overrides: Record<string, string> = {}) =>
      new URL((await login(PASSWORD, overrides)).headers.get("location")!).searchParams.get("code")!;
    const token = async (fields: Record<string, string>) => {
      const response = await fetch(`${base}/token`, {
        method: "POST",
        body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...fields }),
      });
      return { status: response.status, body: await response.json() as any };
    };
    const exchange = (value: string, overrides: Record<string, string> = {}) =>
      token({ grant_type: "authorization_code", code: value, redirect_uri: REDIRECT, ...overrides });
    const refresh = (value: string, overrides: Record<string, string> = {}) =>
      token({ grant_type: "refresh_token", refresh_token: value, ...overrides });
    const link = async () => (await exchange(await code())).body as { access_token: string; refresh_token: string };
    const send = async (accessToken: string | undefined, body: unknown) => {
      const response = await fetch(base, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      return { status: response.status, headers: response.headers, body: await response.json() as any };
    };
    return { base, authorizeUrl, login, code, token, exchange, refresh, link, send };
  };
  return { ...await start(), start, clock, config, entities, get, post };
}

const intent = (name: string, payload?: unknown, requestId = "request-1") => ({
  requestId, inputs: [{ intent: `action.devices.${name}`, payload }],
});
const onOff = (ids: string[], on: unknown = true, command = "action.devices.commands.OnOff") => ({
  commands: [{ devices: ids.map((id) => ({ id })), execution: [{ command, params: { on } }] }],
});

test("stays disabled unless every setting is valid", (t) => {
  const logged = t.mock.method(console, "error", () => {});
  assert.equal(loadGoogleHomeConfig({}), undefined);
  assert.equal(logged.mock.callCount(), 0);
  for (const name of Object.keys(ENV)) {
    assert.equal(loadGoogleHomeConfig({ ...ENV, [name]: "" }), undefined, name);
  }
  for (const override of [
    { GOOGLE_HOME_CLIENT_SECRET: "short" },
    { GOOGLE_HOME_OWNER_PASSWORD: "short" },
    { GOOGLE_HOME_PROJECT_ID: "project/../other" },
    { GOOGLE_HOME_ENTITY_IDS: `${LIGHT},lock.example_door` },
  ]) assert.equal(loadGoogleHomeConfig({ ...ENV, ...override }), undefined);
  assert.ok(!JSON.stringify(logged.mock.calls.map((call) => call.arguments)).includes(CLIENT_SECRET));
  assert.deepEqual(loadGoogleHomeConfig(ENV)?.redirectUris, [REDIRECT, SANDBOX_REDIRECT]);
});

test("OAuth: owner logs in, Google exchanges the code and completes SYNC", async (t) => {
  const home = await setup(t);
  const page = await fetch(home.authorizeUrl());
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(page.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, /type="password"/);
  assert.match(html, /Link Home Assistant Voice Assistant to Google/);
  assert.match(html, /you authorize Google to control the lights and switches/);

  const redirected = await home.login();
  assert.equal(redirected.status, 302);
  const location = new URL(redirected.headers.get("location")!);
  assert.equal(location.origin + location.pathname, REDIRECT);
  assert.equal(location.searchParams.get("state"), "a b&c=d");

  const tokens = await home.exchange(location.searchParams.get("code")!);
  assert.equal(tokens.status, 200);
  assert.equal(tokens.body.token_type, "Bearer");
  assert.equal(tokens.body.expires_in, 3600);
  const synced = await home.send(tokens.body.access_token, intent("SYNC"));
  assert.equal(synced.status, 200);
  assert.deepEqual(synced.body, {
    requestId: "request-1",
    payload: {
      agentUserId: "owner",
      devices: [
        {
          id: LIGHT, type: "action.devices.types.LIGHT", traits: ["action.devices.traits.OnOff"],
          name: { name: "Bathroom light" }, willReportState: false,
        },
        {
          id: SWITCH, type: "action.devices.types.SWITCH", traits: ["action.devices.traits.OnOff"],
          name: { name: "Fan" }, willReportState: false,
        },
      ],
    },
  });
});

test("authorize rejects bad clients and redirects without redirecting", async (t) => {
  const home = await setup(t);
  for (const overrides of [
    { redirect_uri: "https://attacker.example/r/test-project" },
    { redirect_uri: `${REDIRECT}/extra` },
    { redirect_uri: `${REDIRECT}?next=x` },
    { redirect_uri: "https://oauth-redirect.googleusercontent.com/r/other-project" },
    { client_id: "other-client" },
    { response_type: "token" },
  ]) {
    assert.equal((await fetch(home.authorizeUrl(overrides), { redirect: "manual" })).status, 400);
    const posted = await home.login(PASSWORD, overrides);
    assert.equal(posted.status, 400);
    assert.equal(posted.headers.get("location"), null);
  }
});

test("wrong passwords issue no code and lock login out", async (t) => {
  const home = await setup(t);
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await home.login("wrong");
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("location"), null);
  }
  const locked = await home.login();
  assert.equal(locked.status, 429);
  assert.equal(locked.headers.get("location"), null);
  home.clock.now += 15 * 60_000;
  assert.equal((await home.login()).status, 302);
});

test("codes are single-use, short-lived and bound to client and redirect", async (t) => {
  const home = await setup(t);
  const rejected = { status: 400, body: { error: "invalid_grant" } };

  const used = await home.code();
  assert.equal((await home.exchange(used)).status, 200);
  assert.deepEqual(await home.exchange(used), rejected);

  const mismatched = await home.code();
  assert.deepEqual(await home.exchange(mismatched, { redirect_uri: SANDBOX_REDIRECT }), rejected);
  assert.deepEqual(await home.exchange(mismatched), rejected, "a failed exchange consumes the code");

  const expired = await home.code();
  home.clock.now += 10 * 60_000;
  assert.deepEqual(await home.exchange(expired), rejected);

  const valid = await home.code();
  assert.deepEqual(await home.exchange(valid, { client_secret: "wrong" }), rejected);
  assert.deepEqual(await home.exchange(valid, { client_id: "wrong" }), rejected);
  assert.deepEqual(await home.token({ grant_type: "password" }), rejected);
  assert.equal((await home.exchange(valid)).status, 200, "strangers cannot consume a code");

  const sandbox = await home.code({ redirect_uri: SANDBOX_REDIRECT });
  assert.equal((await home.exchange(sandbox, { redirect_uri: SANDBOX_REDIRECT })).status, 200);
});

test("bad client credentials are rate limited without blocking Google", async (t) => {
  const home = await setup(t);
  const { refresh_token } = await home.link();
  for (let attempt = 0; attempt < 20; attempt++) {
    assert.equal((await home.refresh(refresh_token, { client_secret: "wrong" })).status, 400);
  }
  assert.equal((await home.refresh(refresh_token, { client_secret: "wrong" })).status, 429);
  assert.equal((await home.refresh(refresh_token)).status, 200);
  for (let attempt = 0; attempt < 58; attempt++) await home.refresh(refresh_token);
  assert.equal((await home.refresh(refresh_token)).status, 429, "authenticated requests are limited too");
});

test("access tokens expire and the refresh token renews them", async (t) => {
  const home = await setup(t);
  const { access_token, refresh_token } = await home.link();
  home.clock.now += 3600_000;
  const expired = await home.send(access_token, intent("EXECUTE", onOff([LIGHT])));
  assert.equal(expired.status, 401);
  assert.match(expired.headers.get("www-authenticate")!, /invalid_token/);
  assert.deepEqual(expired.body, {
    requestId: "request-1", payload: { errorCode: "authFailure", status: "ERROR" },
  });
  assert.equal(home.post.mock.callCount(), 0);

  const renewed = await home.refresh(refresh_token);
  assert.equal(renewed.status, 200);
  assert.equal((await home.send(renewed.body.access_token, intent("SYNC"))).status, 200);
  assert.deepEqual(await home.refresh("wrong"), { status: 400, body: { error: "invalid_grant" } });
});

test("the link survives a restart and is stored only as a hash", async (t) => {
  const home = await setup(t);
  const { access_token, refresh_token } = await home.link();
  const stored = fs.readFileSync(home.config.grantFile, "utf8");
  assert.ok(!stored.includes(refresh_token) && !stored.includes(access_token));
  assert.equal(fs.statSync(home.config.grantFile).mode & 0o777, 0o600);

  const restarted = await home.start();
  assert.equal((await restarted.send(access_token, intent("SYNC"))).status, 401);
  const renewed = await restarted.refresh(refresh_token);
  assert.equal((await restarted.send(renewed.body.access_token, intent("SYNC"))).status, 200);
});

test("linking again replaces the previous link", async (t) => {
  const home = await setup(t);
  const first = await home.link();
  const second = await home.link();
  assert.equal((await home.send(first.access_token, intent("SYNC"))).status, 401);
  assert.equal((await home.refresh(first.refresh_token)).status, 400);
  assert.equal((await home.send(second.access_token, intent("SYNC"))).status, 200);
});

test("DISCONNECT revokes access and refresh tokens, including after a restart", async (t) => {
  const home = await setup(t);
  const { access_token, refresh_token } = await home.link();
  const response = await home.send(access_token, intent("DISCONNECT"));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {});
  assert.equal((await home.send(access_token, intent("EXECUTE", onOff([LIGHT])))).status, 401);
  assert.equal((await home.refresh(refresh_token)).status, 400);
  assert.equal((await (await home.start()).refresh(refresh_token)).status, 400);
  assert.equal(home.post.mock.callCount(), 0);
});

test("DISCONNECT can be retried if grant removal fails", async (t) => {
  const home = await setup(t);
  const { access_token, refresh_token } = await home.link();
  t.mock.method(fs, "rmSync", () => {
    throw new Error("Cannot remove stored grant");
  }, { times: 1 });

  const failed = await home.send(access_token, intent("DISCONNECT"));
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: "server_error" });
  assert.ok(fs.existsSync(home.config.grantFile));

  const retried = await home.send(access_token, intent("DISCONNECT"));
  assert.equal(retried.status, 200);
  assert.deepEqual(retried.body, {});
  assert.ok(!fs.existsSync(home.config.grantFile));
  assert.equal((await home.send(access_token, intent("SYNC"))).status, 401);
  assert.equal((await (await home.start()).refresh(refresh_token)).status, 400);
});

test("missing and unknown tokens never reach Home Assistant", async (t) => {
  const home = await setup(t);
  for (const token of [undefined, "unknown"]) {
    for (const name of ["SYNC", "QUERY", "EXECUTE", "DISCONNECT"]) {
      const response = await home.send(token, intent(name, onOff([LIGHT])));
      assert.equal(response.status, 401);
      assert.equal(response.body.payload.errorCode, "authFailure");
    }
  }
  assert.equal(home.get.mock.callCount() + home.post.mock.callCount(), 0);
});

test("QUERY reports current, offline, unknown and unexposed devices", async (t) => {
  const home = await setup(t);
  const { access_token } = await home.link();
  const query = async (ids: string[]) => (await home.send(access_token, intent("QUERY", {
    devices: ids.map((id) => ({ id })),
  }))).body;
  assert.deepEqual(await query([LIGHT, SWITCH, HIDDEN]), {
    requestId: "request-1",
    payload: {
      devices: {
        [LIGHT]: { online: true, status: "SUCCESS", on: false },
        [SWITCH]: { online: true, status: "SUCCESS", on: true },
        [HIDDEN]: { online: false, status: "ERROR", errorCode: "deviceNotFound" },
      },
    },
  });
  home.entities.get(LIGHT)!.state = "unavailable";
  home.entities.get(SWITCH)!.state = "unknown";
  assert.deepEqual((await query([LIGHT, SWITCH])).payload.devices, {
    [LIGHT]: { online: false, status: "OFFLINE", errorCode: "deviceOffline" },
    [SWITCH]: { online: true, status: "ERROR", errorCode: "transientError" },
  });
});

test("EXECUTE controls the requested entity and returns its state", async (t) => {
  const home = await setup(t);
  const { access_token } = await home.link();
  const response = await home.send(access_token, intent("EXECUTE", onOff([LIGHT])));
  assert.deepEqual(response.body, {
    requestId: "request-1",
    payload: { commands: [{ ids: [LIGHT], status: "SUCCESS", states: { online: true, on: true } }] },
  });
  assert.deepEqual(home.post.mock.calls.map((call) => call.arguments.slice(0, 2)), [
    ["http://ha.invalid/api/services/light/turn_on", { entity_id: LIGHT }],
  ]);

  await home.send(access_token, intent("EXECUTE", onOff([SWITCH], false), "request-2"));
  assert.deepEqual(home.post.mock.calls[1].arguments.slice(0, 2),
    ["http://ha.invalid/api/services/switch/turn_off", { entity_id: SWITCH }]);
});

test("EXECUTE verifies a delayed state change without repeating the command", async (t) => {
  const home = await setup(t);
  const { access_token } = await home.link();
  home.post.mock.mockImplementation(async () => ({ status: 200, data: [] }));
  let checks = 0;
  home.get.mock.mockImplementation(async (url: string) => {
    if (!url.endsWith(`/api/states/${LIGHT}`)) {
      return { status: 200, data: [...home.entities.values()] };
    }
    const light = home.entities.get(LIGHT)!;
    checks += 1;
    return { status: 200, data: { ...light, state: checks === 1 ? "off" : "on" } };
  });
  const request = intent("EXECUTE", onOff([LIGHT]));
  const [response, duplicate] = await Promise.all([
    home.send(access_token, request),
    home.send(access_token, request),
  ]);
  assert.deepEqual(response.body.payload.commands, [
    { ids: [LIGHT], status: "SUCCESS", states: { online: true, on: true } },
  ]);
  assert.deepEqual(duplicate.body, response.body);
  assert.equal(checks, 2);
  assert.equal(home.post.mock.callCount(), 1);
});

test("EXECUTE returns a final error if the state remains unchanged", async (t) => {
  const home = await setup(t);
  const { access_token } = await home.link();
  home.post.mock.mockImplementation(async () => ({ status: 200, data: [] }));
  const request = intent("EXECUTE", onOff([LIGHT]));
  const response = await home.send(access_token, request);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.payload.commands, [
    { ids: [LIGHT], status: "ERROR", errorCode: "transientError" },
  ]);
  assert.deepEqual((await home.send(access_token, request)).body, response.body);
  assert.equal(home.get.mock.callCount(), 6, "discovery plus five state checks");
  assert.equal(home.post.mock.callCount(), 1);
});

test("EXECUTE reports a failed state check for the affected device", async (t) => {
  const home = await setup(t);
  const { access_token } = await home.link();
  home.get.mock.mockImplementation(async (url: string) => {
    const id = /\/api\/states\/(.+)$/.exec(url)?.[1];
    if (id === LIGHT) throw new Error("State request timed out");
    return { status: 200, data: id ? home.entities.get(id) : [...home.entities.values()] };
  });
  const request = intent("EXECUTE", onOff([LIGHT, SWITCH]));
  const response = await home.send(access_token, request);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.payload.commands, [
    { ids: [LIGHT], status: "ERROR", errorCode: "transientError" },
    { ids: [SWITCH], status: "SUCCESS", states: { online: true, on: true } },
  ]);
  assert.deepEqual((await home.send(access_token, request)).body, response.body);
  assert.equal(home.post.mock.callCount(), 2);
});

test("repeated request IDs act once and return the original result", async (t) => {
  const home = await setup(t);
  const { access_token } = await home.link();
  const request = intent("EXECUTE", onOff([LIGHT]));
  const [first, concurrent] = await Promise.all([
    home.send(access_token, request), home.send(access_token, request),
  ]);
  home.entities.get(LIGHT)!.state = "off";
  const retry = await home.send(access_token, request);
  assert.equal(first.body.payload.commands[0].status, "SUCCESS");
  assert.deepEqual(concurrent.body, first.body);
  assert.deepEqual(retry.body, first.body);
  assert.equal(home.post.mock.callCount(), 1);

  const reused = await home.send(access_token, intent("EXECUTE", onOff([SWITCH], false)));
  assert.equal(reused.body.payload.errorCode, "hardError");
  assert.equal(home.post.mock.callCount(), 1, "an ID reused for another command must not act");
});

test("EXECUTE refuses unexposed, unsupported and offline targets without acting", async (t) => {
  const home = await setup(t);
  const { access_token } = await home.link();
  home.entities.get(SWITCH)!.state = "unavailable";
  const brightness = "action.devices.commands.BrightnessAbsolute";
  const mixed = onOff([LIGHT]);
  mixed.commands[0].execution.push({ command: brightness, params: { on: 50 } });
  const cases: Array<[unknown, object]> = [
    [onOff([HIDDEN]), { ids: [HIDDEN], status: "ERROR", errorCode: "deviceNotFound" }],
    [onOff(["lock.example_door"]), { ids: ["lock.example_door"], status: "ERROR", errorCode: "deviceNotFound" }],
    [onOff([LIGHT], 50, brightness), { ids: [LIGHT], status: "ERROR", errorCode: "functionNotSupported" }],
    [onOff([LIGHT], "yes"), { ids: [LIGHT], status: "ERROR", errorCode: "functionNotSupported" }],
    [mixed, { ids: [LIGHT], status: "ERROR", errorCode: "functionNotSupported" }],
    [onOff([SWITCH]), { ids: [SWITCH], status: "OFFLINE", errorCode: "deviceOffline", states: { online: false } }],
  ];
  for (const [index, [payload, expected]] of cases.entries()) {
    const response = await home.send(access_token, intent("EXECUTE", payload, `request-${index}`));
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.payload.commands, [expected]);
  }
  assert.equal(home.post.mock.callCount(), 0);

  const partial = await home.send(access_token, intent("EXECUTE", onOff([LIGHT, SWITCH]), "partial"));
  assert.deepEqual(partial.body.payload.commands.map((c: { status: string }) => c.status), ["SUCCESS", "OFFLINE"]);
});

test("malformed payloads get valid error responses without acting", async (t) => {
  const home = await setup(t);
  const { access_token } = await home.link();
  for (const body of [
    "{",
    {},
    { requestId: "request-1" },
    { requestId: 7, inputs: [{ intent: "action.devices.SYNC" }] },
    { requestId: "request-1", inputs: [] },
    intent("QUERY"),
    intent("EXECUTE", { commands: [] }),
    intent("EXECUTE", { commands: [{ devices: [{ id: LIGHT }] }] }),
  ]) {
    const response = await home.send(access_token, body);
    assert.equal(response.status, 200);
    assert.equal(typeof response.body.requestId, "string");
    assert.deepEqual(response.body.payload, { errorCode: "hardError", status: "ERROR" });
  }
  const unknown = await home.send(access_token, intent("OTHER"));
  assert.equal(unknown.body.payload.errorCode, "functionNotSupported");
  assert.equal(home.post.mock.callCount(), 0);
});

test("Home Assistant failures return Google errors", async (t) => {
  const home = await setup(t);
  const { access_token } = await home.link();
  home.post.mock.mockImplementation(async () => { throw new Error("connect ECONNREFUSED ha.invalid"); });
  const failed = await home.send(access_token, intent("EXECUTE", onOff([LIGHT])));
  assert.equal(failed.status, 200);
  assert.deepEqual(failed.body.payload.commands, [{ ids: [LIGHT], status: "ERROR", errorCode: "hardError" }]);

  home.get.mock.mockImplementation(async () => { throw new Error("connect ECONNREFUSED ha.invalid"); });
  const requests: Array<[string, unknown]> = [
    ["SYNC", undefined],
    ["QUERY", { devices: [{ id: LIGHT }] }],
    ["EXECUTE", onOff([LIGHT])],
  ];
  for (const [name, payload] of requests) {
    const response = await home.send(access_token, intent(name, payload, `down-${name}`));
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, {
      requestId: `down-${name}`, payload: { errorCode: "transientError", status: "ERROR" },
    });
  }
  assert.equal(home.post.mock.callCount(), 1);
});
