import assert from "node:assert/strict";
import test from "node:test";
import { Databases } from "@azure/cosmos";
import { CronJobScheduler } from "../src/cronJobs";
import { describeDeviceMonitorConfigError, parseDeviceMonitorJobs, registerDeviceMonitorJobs } from "../src/deviceMonitorJobs";
import { z } from "zod";
import type { CronJob } from "../src/cronJobs";
import type { HassState } from "../src/types/ha";

const now = Date.parse("2026-11-15T12:00:00Z");
const input = {
  id: "test-device", cron: "* * * * * *", entityId: "switch.test_device",
  conditions: [{ field: "state", operator: "equals", value: "on" }],
  announcement: "Check the device", minStateDurationSeconds: 3000,
};

function fixture(overrides: Record<string, unknown> = {}) {
  const registered: CronJob[] = [];
  const announcements: string[] = [];
  let clock = now;
  const entityId = (overrides.entityId as string | undefined) ?? input.entityId;
  let state: HassState = {
    entity_id: entityId, state: "on", attributes: {},
    last_changed: new Date(now - 3_000_000).toISOString(),
  };
  const jobs = parseDeviceMonitorJobs([{ ...input, ...overrides }]);
  const controller = new AbortController();
  let reads = 0;
  registerDeviceMonitorJobs(jobs, { register: job => registered.push(job) }, {
    now: () => clock,
    readState: async (id, signal) => {
      assert.equal(id, entityId);
      assert.equal(signal.aborted, false);
      reads++;
      return state;
    },
    announce: message => announcements.push(message),
  });
  return {
    registered, announcements, controller,
    get reads() { return reads; },
    setState: (next: Partial<HassState>) => { state = { ...state, ...next }; },
    run: () => registered[0].run(controller.signal, "scheduled"),
    /** Poll at an offset from `now` with a sensor value updated at that moment. */
    poll: async (seconds: number, value: string) => {
      clock = now + seconds * 1000;
      const timestamp = new Date(clock).toISOString();
      state = { ...state, state: value, last_changed: timestamp, last_updated: timestamp };
      await registered[0].run(controller.signal, "scheduled");
      return announcements.length;
    },
  };
}

test("no Cosmos credentials means no device monitors and no database access", async t => {
  process.env.AZURE_COSMOS_ENDPOINT = "";
  process.env.AZURE_COSMOS_KEY = "";
  const connect = t.mock.method(Databases.prototype, "createIfNotExists", () => assert.fail("Unexpected Cosmos connection"));
  const { loadDeviceMonitorJobs } = await import("../src/cosmos");
  assert.deepEqual(await loadDeviceMonitorJobs(), []);
  assert.equal(connect.mock.callCount(), 0);
});

test("configuration rejects invalid cron, timezone, IDs, conditions and duplicate IDs", () => {
  for (const overrides of [
    { cron: "61 * * * * *" }, { timezone: "Invalid/Zone" }, { entityId: "../../api/services" },
    { conditions: [] }, { conditions: [{ field: "invalid", operator: "equals", value: "on" }] },
    { minStateDurationSeconds: -1 }, { announcementPolicy: "invalid" }, { typo: true },
  ]) assert.throws(() => parseDeviceMonitorJobs([{ ...input, ...overrides }]));
  assert.throws(() => parseDeviceMonitorJobs([input, input]), /Duplicate job ID/);
});

test("startup diagnostics report Cosmos status and schema failures without exposing values", () => {
  const secret = "private-household-device-and-announcement";
  assert.deepEqual(describeDeviceMonitorConfigError(Object.assign(new Error(secret), { code: 403 })), { type: "Error", statusCode: 403 });
  try {
    parseDeviceMonitorJobs([{ ...input, timezone: secret, conditions: [{ field: secret, operator: "equals", value: secret }], [secret]: secret }]);
    assert.fail("Expected invalid configuration");
  } catch (error) {
    const details = describeDeviceMonitorConfigError(error);
    assert.deepEqual(details.type, "ZodError");
    assert.match(JSON.stringify(details), /timezone|conditions/);
    assert.doesNotMatch(JSON.stringify(details), new RegExp(secret));
  }
  const custom = new z.ZodError([{ code: "custom", path: [2, "conditions", 0, secret], message: secret }]);
  assert.deepEqual(describeDeviceMonitorConfigError(custom), {
    type: "ZodError", issues: [{ code: "custom", path: [2, "conditions", 0, "[redacted]"] }],
  });
  assert.deepEqual(describeDeviceMonitorConfigError(Object.assign(new Error(secret), { code: secret })), { type: "Error" });
  assert.deepEqual(describeDeviceMonitorConfigError(secret), { type: "UnknownError" });
});

test("state-duration checks use HA timestamps, cancel on off, and announce once per episode", async () => {
  const f = fixture();
  assert.equal(f.registered[0].expression, "* * * * * *");
  f.setState({ last_changed: new Date(now - 2_999_999).toISOString() });
  await f.run(); assert.deepEqual(f.announcements, []);
  f.setState({ state: "off", last_changed: new Date(now - 3_000_000).toISOString() });
  await f.run(); assert.deepEqual(f.announcements, []);
  f.setState({ state: "on" });
  await f.run(); await f.run(); assert.deepEqual(f.announcements, [input.announcement]);
  // A new off/on cycle can finish entirely between polls; last_changed identifies it.
  f.setState({ last_changed: new Date(now - 3_000_001).toISOString() });
  await f.run(); assert.equal(f.announcements.length, 2);
});

test("unknown, unavailable, wrong-entity and missing/invalid/future timestamps never satisfy a duration", async () => {
  const f = fixture();
  for (const state of ["unknown", "unavailable", "off"]) { f.setState({ state }); await f.run(); }
  f.setState({ state: "on", entity_id: "switch.another_device" }); await f.run();
  f.setState({ entity_id: input.entityId });
  for (const last_changed of [undefined, "invalid", new Date(now + 1000).toISOString()]) {
    f.setState({ last_changed }); await f.run();
  }
  assert.deepEqual(f.announcements, []);
});

test("all state/attribute conditions must match and daily checks may announce on every run", async () => {
  const f = fixture({
    minStateDurationSeconds: 0, announcementPolicy: "everyMatch", timezone: "America/New_York", cron: "0 9 * * *",
    conditions: [
      { field: "state", operator: "notEquals", value: "docked" },
      { field: "attributes.status", operator: "notEquals", value: "Charging" },
    ],
  });
  await f.run(); assert.deepEqual(f.announcements, []); // Missing status.
  f.setState({ attributes: { status: "Charging" } }); await f.run(); assert.deepEqual(f.announcements, []);
  f.setState({ attributes: { status: "Stuck" } }); await f.run(); await f.run();
  assert.deepEqual(f.announcements, [input.announcement, input.announcement]);
  assert.equal(f.registered[0].timezone, "America/New_York");
});

test("inherited attributes never satisfy conditions, including notEquals", async () => {
  for (const attribute of ["constructor", "toString", "__proto__", "status"]) {
    for (const operator of ["equals", "notEquals"]) {
      const f = fixture({
        minStateDurationSeconds: 0,
        conditions: [{ field: `attributes.${attribute}`, operator, value: "Stuck" }],
      });
      f.setState({ attributes: Object.create({ status: "Stuck" }) });
      await f.run();
      assert.deepEqual(f.announcements, [], `${attribute} must be an own attribute`);
    }
  }
  const own = fixture({
    minStateDurationSeconds: 0,
    conditions: [{ field: "attributes.constructor", operator: "notEquals", value: "Charging" }],
  });
  own.setState({ attributes: JSON.parse('{"constructor":"Stuck"}') });
  await own.run();
  assert.deepEqual(own.announcements, [input.announcement], "explicit own attributes remain supported");
});

test("disabled jobs do not register and aborted reads cannot announce", async () => {
  const disabled = fixture({ enabled: false });
  assert.equal(disabled.registered.length, 0); assert.equal(disabled.reads, 0);
  const f = fixture();
  // Abort while the asynchronous read is yielding its result.
  const pending = f.run(); f.controller.abort(); await pending;
  assert.deepEqual(f.announcements, []);
});

test("a transient read failure leaves the episode eligible for a later retry", async () => {
  let job!: CronJob;
  let reads = 0, announcements = 0;
  registerDeviceMonitorJobs(parseDeviceMonitorJobs([input]), { register: next => { job = next; } }, {
    now: () => now,
    readState: async () => {
      if (++reads === 1) throw new Error("Temporary HA failure");
      return { entity_id: input.entityId, state: "on", attributes: {}, last_changed: new Date(now - 3_000_000).toISOString() };
    },
    announce: () => { announcements++; },
  });
  const signal = new AbortController().signal;
  await assert.rejects(async () => job.run(signal, "scheduled"), /Temporary HA failure/);
  await job.run(signal, "scheduled"); assert.equal(announcements, 1);
});


test("scheduler startup errors identify invalid fields without including configuration values", () => {
  const scheduler = new CronJobScheduler();
  for (const [field, job] of [
    ["cron", { expression: "private-invalid-expression" }],
    ["timezone", { expression: "* * * * * *", timezone: "private-invalid-zone" }],
  ] as const) {
    try {
      scheduler.register({ id: "private-job", run: () => {}, ...job });
      assert.fail("Expected invalid scheduler settings");
    } catch (error) {
      assert.deepEqual(describeDeviceMonitorConfigError(error), { type: "CronJobConfigurationError", field });
      assert.doesNotMatch(JSON.stringify(describeDeviceMonitorConfigError(error)), /private/);
    }
  }
});

const threshold = (operator: string, value: unknown, overrides: Record<string, unknown> = {}) => ({
  entityId: "sensor.test_reading", minStateDurationSeconds: 0,
  conditions: [{ field: "state", operator, value }], ...overrides,
});

test("numeric operators require a numeric threshold", () => {
  for (const operator of ["greaterThan", "lessThan"]) {
    for (const value of ["25", "", "warm", true, null, undefined, NaN, Infinity]) {
      assert.throws(() => parseDeviceMonitorJobs([{ ...input, ...threshold(operator, value) }]), z.ZodError);
    }
    parseDeviceMonitorJobs([{ ...input, ...threshold(operator, -2.5) }]);
  }
  try {
    parseDeviceMonitorJobs([{ ...input, ...threshold("greaterThan", "private-value") }]);
    assert.fail("Expected invalid configuration");
  } catch (error) {
    assert.deepEqual(describeDeviceMonitorConfigError(error), {
      type: "ZodError", issues: [{ code: "invalid_type", path: [0, "conditions", 0, "value"] }],
    });
  }
});

test("greaterThan and lessThan compare string states and numeric attributes exclusively", async () => {
  for (const [operator, value, reading, expected] of [
    ["greaterThan", 25, "25.1", 1], ["greaterThan", 25, "25", 0], ["greaterThan", 25, "9", 0],
    ["greaterThan", -5, "-4.5", 1], ["greaterThan", 25, "1e2", 1],
    ["lessThan", 20, "19.9", 1], ["lessThan", 20, "20.0", 0], ["lessThan", 20, "100", 0],
  ] as const) {
    assert.equal(await fixture(threshold(operator, value)).poll(0, reading), expected, `${reading} ${operator} ${value}`);
    const f = fixture(threshold(operator, value, { conditions: [{ field: "attributes.level", operator, value }] }));
    f.setState({ attributes: { level: Number(reading) } });
    await f.run(); assert.equal(f.announcements.length, expected);
  }
});

test("empty, non-numeric and unavailable readings never satisfy numeric operators", async () => {
  for (const [operator, value] of [["greaterThan", -1], ["lessThan", 1000]] as const) {
    const f = fixture(threshold(operator, value));
    for (const reading of ["", " ", "unknown", "unavailable", "on", "12abc", "0x10", "1,5", "NaN", "Infinity", "-Infinity", "1e999"]) {
      assert.equal(await f.poll(0, reading), 0, `${JSON.stringify(reading)} must not match`);
    }
    const attribute = fixture(threshold(operator, value, { conditions: [{ field: "attributes.level", operator, value }] }));
    for (const level of [undefined, null, "", true, [5], {}, NaN]) {
      attribute.setState({ attributes: { level } });
      await attribute.run(); assert.deepEqual(attribute.announcements, []);
    }
  }
});

test("a fluctuating reading announces once per threshold crossing", async () => {
  const f = fixture(threshold("greaterThan", 25));
  assert.equal(await f.poll(0, "24"), 0);
  assert.equal(await f.poll(10, "26"), 1);
  assert.equal(await f.poll(20, "27.5"), 1);
  assert.equal(await f.poll(30, "26.1"), 1);
  // Dropouts are not crossings.
  assert.equal(await f.poll(40, "unavailable"), 1);
  assert.equal(await f.poll(50, "26.2"), 1);
  assert.equal(await f.poll(60, ""), 1);
  assert.equal(await f.poll(70, "26.3"), 1);
  assert.equal(await f.poll(80, "25"), 1);
  assert.equal(await f.poll(90, "26"), 2);

  const every = fixture(threshold("greaterThan", 25, { announcementPolicy: "everyMatch" }));
  assert.equal(await every.poll(0, "26"), 1);
  assert.equal(await every.poll(10, "27"), 2);
});

test("threshold duration measures time past the threshold, not time at one value", async () => {
  const f = fixture(threshold("lessThan", 20, { minStateDurationSeconds: 60 }));
  assert.equal(await f.poll(0, "19"), 0);
  assert.equal(await f.poll(30, "18"), 0);
  assert.equal(await f.poll(59, "17"), 0);
  assert.equal(await f.poll(60, "16"), 1);
  assert.equal(await f.poll(200, "15"), 1);
  // Recovery and dropouts both restart the duration.
  assert.equal(await f.poll(210, "21"), 1);
  assert.equal(await f.poll(220, "19"), 1);
  assert.equal(await f.poll(270, "unavailable"), 1);
  assert.equal(await f.poll(280, "19"), 1);
  assert.equal(await f.poll(339, "18"), 1);
  assert.equal(await f.poll(340, "19"), 2);
});

test("a threshold duration counts time before the first poll from last_updated, not last_changed", async () => {
  const f = fixture(threshold("greaterThan", 25, { minStateDurationSeconds: 60 }));
  const longAgo = new Date(now - 3_000_000).toISOString();
  for (const last_updated of [undefined, "invalid", new Date(now + 1000).toISOString(), new Date(now - 59_000).toISOString()]) {
    const fresh = fixture(threshold("greaterThan", 25, { minStateDurationSeconds: 60 }));
    fresh.setState({ state: "26", last_changed: longAgo, last_updated });
    await fresh.run(); assert.deepEqual(fresh.announcements, []);
  }
  f.setState({ state: "26", last_updated: new Date(now - 60_000).toISOString() });
  await f.run(); assert.equal(f.announcements.length, 1);
});

test("a door left open announces once after the configured duration", async () => {
  const f = fixture({ entityId: "binary_sensor.test_door", minStateDurationSeconds: 300 });
  assert.equal(await f.poll(0, "on"), 0);
  f.setState({ last_changed: new Date(now - 299_000).toISOString() });
  await f.run(); assert.equal(f.announcements.length, 0);
  f.setState({ last_changed: new Date(now - 300_000).toISOString() });
  await f.run(); await f.run(); assert.equal(f.announcements.length, 1);
  assert.equal(await f.poll(10, "off"), 1);
});
