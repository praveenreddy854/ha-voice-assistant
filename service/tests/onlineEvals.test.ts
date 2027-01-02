import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { EvalStore } from "../src/evals/store";
import { onlineEvalConfig } from "../src/evals/online/config";
import { OnlineEvalEngine, onlineRecordId, isSampled, type OnlineRecord, type OnlineSnapshot, type OnlineResult } from "../src/evals/online/engine";
import { onlineAssessment } from "../src/evals/online/snapshot";
import { evaluateOnline, ONLINE_GRADER_VERSION } from "../src/evals/online/quality";
import { onlineSummary, createOnlineRouter } from "../src/evals/online/api";
import { OnlineEvalSupervisor } from "../src/evals/online/supervisor";
import { runOnlineWorker } from "../src/evals/online/worker";
import type { AgentTrace } from "../src/tracing/agentTraceStore";
import type { Assessment, Grade, Judge, Verdict } from "../src/evals/types";
import { calibrationReferenceAssessments } from "../src/evals/references";
import express from "express";

const now = () => new Date("2026-11-07T01:00:00Z");
function trace(id = "session", options: Partial<AgentTrace> = {}): AgentTrace {
  return {
    sessionId: id, agentType: "realtime", userPrompt: "Turn off Samsung TV", startedAt: "2026-11-07T00:59:00Z",
    completedAt: "2026-11-07T00:59:50Z", status: "completed", finalMessage: "On it.",
    events: [], toolResults: [{ toolCallId: "call", toolName: "execute_home_assistant_command", durationMs: 20, observation: "Job accepted", args: { command: "Turn off Samsung TV" } }],
    llmSteps: [], screenshots: [], ...options,
  };
}
function grade(assessment: Assessment, task: Verdict = "pass"): Grade {
  const fact = (verdict: Verdict) => ({ verdict, reason: "Grounded in retained tool evidence", evidenceIds: [assessment.evidence[0].id] });
  return { task: fact(task), handling: fact("pass"), reporting: fact("pass"), recovery: fact("not_applicable"),
    steps: [], gaps: [], context: { task: "routing", target: "Samsung TV", app: "unknown", startingState: "unknown" } };
}
const good: Judge = async assessment => ({ grade: grade(assessment), usage: { totalTokens: 10 } });
async function fixture(fn: (store: EvalStore, engine: OnlineEvalEngine) => Promise<void>, options: { judge?: Judge; config?: Partial<ReturnType<typeof onlineEvalConfig>> } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "online-evals-"));
  const config = { ...onlineEvalConfig(), directory, ...options.config };
  const store = new EvalStore(directory);
  const engine = new OnlineEvalEngine(store, config, async () => ({ primary: options.judge || good, reviewer: good, judgeModel: "primary", reviewerModel: "reviewer" }), now);
  try { await fn(store, engine); } finally { await rm(directory, { recursive: true, force: true }); }
}
const cutoff = "2026-11-07T00:00:00Z";

test("missing judge credentials preserve enrollment and recover interrupted attempts without consuming the queue", async t => {
  const settings = { ONLINE_EVAL_ENABLED: "true", ONLINE_EVAL_DIR: "", AZURE_OPENAI_RESOURCE_NAME_EUS: "test-resource", AZURE_OPENAI_API_KEY_EUS: "test-key" };
  const previous = Object.keys(settings).map(key => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await fixture(async (store, engine) => {
    const interruptedId = onlineRecordId(trace("interrupted"));
    await engine.discover([trace(), trace("interrupted")], cutoff);
    const id = onlineRecordId(trace());
    const queued = await store.read<OnlineRecord>("records", id);
    assert.equal(queued?.status, "queued");
    const interrupted = await store.read<OnlineRecord>("records", interruptedId);
    assert.ok(interrupted);
    await store.write<OnlineRecord>("records", { ...interrupted, status: "running" });
    const start = Date.now();
    let enabledAt: string | undefined;
    for (const invalidKey of ["AZURE_OPENAI_RESOURCE_NAME_EUS", "AZURE_OPENAI_API_KEY_EUS"] as const) {
      Object.assign(process.env, settings, {
        ONLINE_EVAL_DIR: engine.config.directory, [invalidKey]: "",
      });
      await assert.rejects(runOnlineWorker(AbortSignal.timeout(500)), new RegExp(invalidKey));
      assert.deepEqual(await store.read<OnlineRecord>("records", id), queued);
      const enrollment = await store.read<{ enabledAt: string }>("state", "enrollment");
      assert.ok(enrollment);
      const enrolledAt = Date.parse(enrollment.enabledAt);
      assert.ok(enrolledAt >= start && enrolledAt <= Date.now());
      enabledAt ??= enrollment.enabledAt;
      assert.equal(enrollment.enabledAt, enabledAt);
      const recovered = await store.read<OnlineRecord>("records", interruptedId);
      assert.equal(recovered?.status, "eval_error");
      assert.match(recovered?.error ?? "", /explicit retry required/);
      assert.equal(await store.workerIsActive(), false);
      const state = await store.read<{ error?: string; stopped?: boolean }>("state", "worker");
      assert.equal(state?.stopped, true);
      assert.match(state?.error ?? "", new RegExp(invalidKey));
    }
  }, { config: { sampleRate: 1 } });
});

test("online enrollment survives restart; discovery excludes history, incomplete runs and unsupported agents", async () => fixture(async (store, engine) => {
  assert.equal((await engine.enroll()).enabledAt, now().toISOString());
  await engine.discover([trace("old", { startedAt: "2026-10-01T00:00:00Z" }), trace("running", { status: "running" }),
    trace("no-terminal", { completedAt: undefined }), trace("unsupported", { agentType: "unknown" }), trace("new"), trace("ha", { agentType: "home_assistant" })], cutoff);
  assert.equal((await store.list("records")).length, 2);
  await engine.discover([trace("new"), trace("ha", { agentType: "home_assistant" })], cutoff);
  await engine.discover([trace("new", { startedAt: "2026-11-07T00:58:59Z" })], cutoff);
  assert.equal((await store.list("records")).length, 2);
  assert.equal((await engine.enroll()).enabledAt, now().toISOString());
}));

test("capture is separate from grading; one in-flight call and oldest-first durable queue", async () => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const calls: string[] = [];
  await fixture(async (store, engine) => {
    await engine.discover([trace("newer"), trace("older", { startedAt: "2026-11-07T00:55:00Z" })], cutoff);
    assert.deepEqual(calls, []);
    const run = engine.runNext(new AbortController().signal);
    await started;
    assert.equal(await engine.runNext(new AbortController().signal), false);
    assert.deepEqual(calls, ["older"]);
    release(); await run;
    const record = await store.read<OnlineRecord>("records", onlineRecordId(trace("older", { startedAt: "2026-11-07T00:55:00Z" })));
    assert.equal(record?.status, "completed"); assert.equal(record?.judgeUsage?.totalTokens, 20);
    assert.equal(record?.judgeModel, "primary"); assert.equal(record?.reviewerModel, "reviewer");
  }, { judge: async assessment => { calls.push(assessment.sourceSessionId!); entered(); await gate; return good(assessment, [], new AbortController().signal); } });
});

test("independent disagreement stays unknown, both judgments and evidence are retained", async () => {
  const assessment = onlineAssessment(trace());
  assert.equal(assessment.evaluationScope, "routing");
  const result = await evaluateOnline(assessment, good, async input => ({ grade: grade(input, "fail") }), new AbortController().signal);
  assert.equal(result.verdicts.task, "unknown"); assert.equal(result.verdicts.reporting, "pass");
  assert.equal(result.reviewRequired, true); assert.equal(result.score, null);
  assert.equal(result.primary.task.verdict, "pass"); assert.equal(result.reviewer.task.verdict, "fail");
  assert.deepEqual(result.disagreements, ["task"]);
});

type Step = [objective: string, verdict: Verdict, evidence: number[]];
/** Steps cite evidence by index; both judges agree on every outcome unless overridden. */
async function compareSteps(primary: Step[], reviewer: Step[], reviewerTask: Verdict = "pass") {
  const assessment = onlineAssessment(trace());
  assessment.evidence = [0, 1, 2].map(index => ({ id: `e${index}`, kind: "tool", text: `Observation ${index}` }));
  const judge = (steps: Step[], task: Verdict): Judge => async input => ({ grade: { ...grade(input, task),
    steps: steps.map(([objective, verdict, evidence]) => ({ objective, verdict, reason: "Grounded", startingState: "unknown", alreadySatisfied: false, evidenceIds: evidence.map(index => `e${index}`) })) } });
  return evaluateOnline(assessment, judge(primary, "pass"), judge(reviewer, reviewerTask), new AbortController().signal);
}
const wordingOnly: Array<[string, Step[], Step[]]> = [
  ["the same steps in different words", [["request_routed", "pass", [0]], ["target_kept", "fail", [1]]], [["routing done", "pass", [0]], ["device retained", "fail", [1]]]],
  ["a step split in two on the same evidence", [["request_routed", "pass", [0, 1]]], [["resolved", "pass", [0]], ["accepted", "pass", [1]]]],
  ["failed steps merged on the same evidence", [["phase_one", "fail", [0]], ["phase_two", "fail", [1]]], [["both_phases", "fail", [0, 1]]]],
  ["partially overlapping evidence with one verdict", [["request_routed", "fail", [0, 1]]], [["routing done", "fail", [1, 2]]]],
  ["a passing step only one judge listed", [["request_routed", "pass", [0]], ["target_kept", "pass", [1]]], [["routing done", "pass", [0]]]],
  ["passing steps on unrelated evidence", [["request_routed", "pass", [0]]], [["target_kept", "pass", [1]]]],
  ["unknown steps without evidence", [["state_verified", "unknown", []]], [["final state seen", "unknown", []]]],
  ["a reworded uncited step cannot be consumed by a cited match",
    [["app_ready", "unknown", []], ["playback", "unknown", [0]]],
    [["app_ready", "unknown", [0]], ["app verified", "unknown", []]]],
  ["the same objective and verdict on different evidence plus a reworded pass", [["target_kept", "fail", [0]], ["a", "pass", [1]]], [["target_kept", "fail", [2]], ["b", "pass", [1]]]],
  ["a citation used only by one judge is not attributed to the other", [[
    "ready", "pass", [0],
  ], ["playing", "fail", [1]]], [["ready", "pass", [2]], ["video absent", "fail", [1, 2]]]],
  ["repeated failures covered by a merged step", [[
    "entity_resolved", "fail", [0],
  ], ["entity_resolved", "fail", [1]]], [["entity_resolved", "fail", [0, 1]]]],
  ["overlapping failures covered by a merged step's combined evidence",
    [["app_ready", "fail", [0, 1]], ["content_playing", "fail", [0, 2]]],
    [["app and playback failed", "fail", [0, 1, 2]]]],
  ["matching uncited verdicts with reordered objectives", [[
    "first", "unknown", [],
  ], ["second", "not_applicable", []]], [["other", "not_applicable", []], ["reworded", "unknown", []]]],
  ["matching repeated uncited objectives with a reworded remainder",
    [["ready", "unknown", []], ["ready", "not_applicable", []], ["playing", "unknown", []]],
    [["ready", "not_applicable", []], ["ready", "unknown", []], ["video started", "unknown", []]]],
  ["one occurrence of a repeated uncited objective is reworded",
    [["verify_state", "unknown", []], ["verify_state", "unknown", []]],
    [["verify_state", "unknown", []], ["state checked", "unknown", []]]],
  ["same-verdict occurrences with the same evidence can merge",
    [["phase", "fail", [0]], ["phase", "fail", [0]]],
    [["phase", "fail", [0]]]],
  ["an exact match can also cover a split with matching evidence",
    [["phase", "fail", [0, 1]], ["phase", "fail", [1]]],
    [["phase", "fail", [0, 1]]]],
  ["a split preserves mixed verdicts across overlapping citations",
    [["phase", "pass", [0, 1, 2]], ["phase", "fail", [0]]],
    [["phase", "pass", [0, 1]], ["phase", "pass", [0, 2]], ["phase", "fail", [0]]]],
  ["a single verdict on the same complete citation set disambiguates a mixed shared citation",
    [["app_ready", "pass", [0, 1]], ["content_playing", "fail", [0, 2]]],
    [["open app", "pass", [1, 0]], ["playback", "fail", [0]]]],
  ["mixed verdicts on shared evidence when the other steps match by objective", [["request_routed", "pass", [0]], ["target_kept", "fail", [0]]], [["request_routed", "pass", [0]], ["device retained", "fail", [0]]]],
];
for (const [name, primary, reviewer] of wordingOnly) test(`step differences do not require review: ${name}`, async () => {
  for (const [left, right] of [[primary, reviewer], [reviewer, primary]]) {
    const result = await compareSteps(left, right);
    assert.deepEqual(result.disagreements, []); assert.equal(result.reviewRequired, false); assert.equal(result.stepDifferences, true);
  }
});
const conflicting: Array<[string, Step[], Step[]]> = [
  ["opposite verdicts on the same evidence", [["request_routed", "pass", [0]]], [["routing done", "fail", [0]]]],
  ["unknown against pass on the same evidence", [["request_routed", "pass", [0]]], [["routing done", "unknown", [0]]]],
  ["one part of a split step failing", [["request_routed", "pass", [0, 1]]], [["resolved", "pass", [0]], ["accepted", "fail", [1]]]],
  ["opposite verdicts on partially overlapping evidence", [["request_routed", "pass", [0, 1]]], [["routing done", "fail", [1, 2]]]],
  ["opposite verdicts on the same objective with unrelated evidence", [["request_routed", "pass", [0]]], [["request_routed", "fail", [1]]]],
  ["a failed step the other judge omitted", [["request_routed", "pass", [0]], ["target_kept", "fail", [1]]], [["routing done", "pass", [0]]]],
  ["failures on unrelated evidence", [["request_routed", "fail", [0]]], [["target_kept", "fail", [1]]]],
  ["a step without evidence that the other judge passed", [["state_verified", "unknown", []]], [["final state seen", "pass", [0]]]],
  ["mixed verdicts on shared evidence that wording cannot pair", [["ready", "pass", [0]], ["playing", "fail", [0]]], [["video started", "pass", [0]], ["tv on", "fail", [0]]]],
  ["one broad citation cannot resolve mixed verdicts on repeated objectives",
    [["phase", "pass", [0, 1]], ["phase", "fail", [0, 2]]],
    [["phase", "pass", [0]], ["phase", "fail", [0]]]],
  ["a repeated objective with its verdicts swapped between evidence", [["phase", "pass", [0]], ["phase", "fail", [1]]], [["phase", "fail", [0]], ["phase", "pass", [1]]]],
  ["identical objectives with evidence swapped between opposite verdicts", [[
    "ready", "pass", [0],
  ], ["playing", "fail", [1]]], [["ready", "pass", [1]], ["playing", "fail", [0]]]],
  ["an unpaired occurrence of a repeated failed objective", [[
    "entity_resolved", "fail", [0],
  ], ["entity_resolved", "fail", [1]]], [["entity_resolved", "fail", [0]]]],
  ["one uncited unknown cannot cover two unknown steps", [[
    "first", "unknown", [],
  ], ["second", "unknown", []]], [["first", "unknown", []]]],
  ["an uncited match cannot cover a separate cited unknown step", [[
    "first", "unknown", [0],
  ], ["first", "unknown", []]], [["first", "unknown", []]]],
  ["an exact match cannot also cover a distinct failed occurrence on a broad citation",
    [["entity_resolved", "fail", [0, 1]], ["entity_resolved", "fail", [0, 2]]],
    [["entity_resolved", "fail", [0, 1]]]],
  ["a reworded exact citation match cannot also cover a separate failure",
    [["app_ready", "fail", [0, 1]], ["content_playing", "fail", [0, 2]]],
    [["open app", "fail", [1, 0]]]],
  ["an exact citation match cannot also cover an omitted failure by objective",
    [["app_ready", "fail", [0]], ["content_playing", "fail", [1]]],
    [["app_ready", "fail", [1]]]],
  ["an objective match cannot also cover a separate failure through partial overlap",
    [["entity_resolved", "fail", [0, 1]], ["task_scheduled", "fail", [0, 2]]],
    [["entity_resolved", "fail", [0]]]],
  ["one partial citation match cannot cover two separate failures",
    [["app_ready", "fail", [0, 1]], ["content_playing", "fail", [0, 2]]],
    [["open app", "fail", [0]]]],
  ["a matching verdict cannot hide a different verdict on identical evidence",
    [["phase", "pass", [0, 1]], ["phase", "fail", [1, 0]]],
    [["phase", "fail", [0, 1]]]],
  ["a shared objective and citation disagree even when a reworded step agrees",
    [["phase", "pass", [0]], ["phase", "fail", [0, 1]]],
    [["phase", "pass", [0]], ["phase", "fail", [1]], ["phase check", "fail", [0, 1]]]],
  ["a repeated objective swaps verdicts across full citation sets whose individual citations agree",
    [["phase", "pass", [0, 1]], ["phase", "fail", [0, 2]],
      ["phase", "pass", [1, 2]], ["phase", "fail", [1, 2]]],
    [["phase", "fail", [1, 0]], ["phase", "pass", [2, 0]],
      ["phase", "pass", [1, 2]], ["phase", "fail", [1, 2]]]],
  ["repeated uncited objectives cannot trade verdicts between them",
    [["ready", "unknown", []], ["ready", "not_applicable", []], ["playing", "unknown", []], ["playing", "unknown", []]],
    [["ready", "unknown", []], ["ready", "unknown", []], ["playing", "not_applicable", []], ["playing", "unknown", []]]],
  ["pass and fail counts differ for repetitions of an identical objective and citation set",
    [["phase", "pass", [0, 1]], ["phase", "pass", [1, 0]], ["phase", "fail", [0, 1]]],
    [["phase", "pass", [0, 1]], ["phase", "fail", [1, 0]], ["phase", "fail", [0, 1]]]],
  ["another step failing on evidence a matching objective passed", [["ready", "pass", [0]]], [["ready", "pass", [1]], ["playing", "fail", [0]]]],
];
for (const [name, primary, reviewer] of conflicting) test(`step conflict requires review: ${name}`, async () => {
  for (const [left, right] of [[primary, reviewer], [reviewer, primary]]) {
    const result = await compareSteps(left, right);
    assert.deepEqual(result.disagreements, ["steps"]); assert.equal(result.reviewRequired, true); assert.equal(result.score, null);
  }
});

test("identical steps record no difference, and reworded steps do not mask an outcome disagreement", async () => {
  const steps: Step[] = [["ready", "pass", [0]], ["playing", "fail", [0]]];
  const same = await compareSteps(steps, [...steps].reverse());
  assert.equal(same.stepDifferences, false); assert.equal(same.reviewRequired, false);
  const sharedObjective: Step[] = [["phase", "pass", [0]], ["phase", "fail", [0]]];
  const exact = await compareSteps(sharedObjective, [...sharedObjective].reverse());
  assert.equal(exact.stepDifferences, false); assert.equal(exact.reviewRequired, false);
  const extraCitation = await compareSteps([["ready", "pass", [0]], ["playing", "fail", [1]]], [["ready", "pass", [0, 1]], ["playing", "fail", [1]]]);
  assert.equal(extraCitation.stepDifferences, false); assert.deepEqual(extraCitation.disagreements, []);
  const outcome = await compareSteps([["request_routed", "pass", [0]]], [["routing done", "pass", [0]]], "fail");
  assert.deepEqual(outcome.disagreements, ["task"]); assert.equal(outcome.reviewRequired, true); assert.equal(outcome.stepDifferences, true);
});

for (const key of ["handling", "reporting", "recovery"] as const) test(`${key} disagreement still requires review`, async () => {
  const result = await evaluateOnline(onlineAssessment(trace()), good, async input => {
    const output = grade(input); output[key].verdict = "unknown";
    return { grade: output };
  }, new AbortController().signal);
  assert.deepEqual(result.disagreements, [key]); assert.equal(result.reviewRequired, true); assert.equal(result.verdicts[key], "unknown");
});

test("a new consensus version leaves completed records alone and labels queued ones with the version that graded them", async () => {
  let calls = 0;
  await fixture(async (store, engine) => {
    await engine.discover([trace("old")], cutoff); await engine.runNext(new AbortController().signal);
    const { stepDifferences: _absent, ...graded } = (await store.read<OnlineRecord>("records", onlineRecordId(trace("old"))))!;
    const old: OnlineRecord = { ...graded, graderVersion: "previous", reviewRequired: true, disagreements: ["steps"], score: null };
    await store.write("records", old);
    calls = 0;
    await engine.discover([trace("old")], cutoff); await engine.recover();
    assert.equal(await engine.runNext(new AbortController().signal), false); assert.equal(calls, 0);
    assert.deepEqual(await store.read<OnlineRecord>("records", old.id), JSON.parse(JSON.stringify(old)));

    await engine.discover([trace("queued")], cutoff);
    const queued = (await store.read<OnlineRecord>("records", onlineRecordId(trace("queued"))))!;
    await store.write("records", { ...queued, graderVersion: "previous" });
    await engine.runNext(new AbortController().signal);
    const current = (await store.read<OnlineRecord>("records", queued.id))!;
    assert.equal(calls, 1); assert.equal(current.graderVersion, ONLINE_GRADER_VERSION); assert.equal(current.stepDifferences, false);

    const summary = onlineSummary([old, current, { ...current, id: "steps", stepDifferences: true }, { ...current, id: "both", stepDifferences: true, reviewRequired: true, disagreements: ["task"] }]);
    assert.equal(summary.reviewRequired, 2); assert.equal(summary.stepsOnly, 1);
    assert.deepEqual(summary.cohorts.map(({ graderVersion, reviewRequired, stepsOnly }) => ({ graderVersion, reviewRequired, stepsOnly })), [
      { graderVersion: "previous", reviewRequired: 1, stepsOnly: 0 }, { graderVersion: ONLINE_GRADER_VERSION, reviewRequired: 1, stepsOnly: 1 },
    ]);
  }, { judge: async (...args) => { calls++; return good(...args); } });
});

test("a fabricated citation fails evaluation rather than producing a pass", async () => {
  await assert.rejects(evaluateOnline(onlineAssessment(trace()), async input => {
    const output = grade(input); output.task.evidenceIds = ["fabricated"];
    return { grade: output };
  }, good, new AbortController().signal), /nonexistent evidence/);
});

test("shared conversation evidence preserves every distinct message and image without quadratic snapshots", () => {
  const messages = [{ role: "user", content: "Use Samsung TV, not the active Apple TV" }, { role: "user", content: [{ type: "image", image: "aW1hZ2U=", mediaType: "image/png" }] }];
  const assessment = onlineAssessment(trace("history", { llmSteps: [1, 2].map(stepNumber => ({
    stepNumber, timestamp: now().toISOString(), finishReason: "tool-calls", text: "", toolCalls: [], messages,
  })) }));
  assert.equal(assessment.evidence.filter(item => item.source === "deduplicated_conversation_snapshot").length, 2);
  assert.equal(assessment.evidence.filter(item => item.id.startsWith("image-")).length, 1);
  assert.ok(assessment.evidence.some(item => item.text.includes("Use Samsung TV, not the active Apple TV")));
  assert.ok(assessment.evidence.filter(item => item.source?.includes(":llm:")).every(item => item.text.includes("messageEvidenceIds")));
});

test("corrupt snapshot fails closed before any judge call", async () => {
  let calls = 0;
  await fixture(async (store, engine) => {
    await engine.discover([trace()], cutoff);
    const id = onlineRecordId(trace());
    const snapshot = (await store.read<OnlineSnapshot>("snapshots", id))!;
    snapshot.assessment.finalResponse = "tampered"; await store.write("snapshots", snapshot);
    await engine.runNext(new AbortController().signal);
    assert.equal(calls, 0); assert.equal((await store.read<OnlineRecord>("records", id))?.status, "eval_error");
  }, { judge: async (...args) => { calls++; return good(...args); } });
});

test("timeouts are terminal evaluation errors, not assistant failures or automatic paid retries", async () => fixture(async (store, engine) => {
  await engine.discover([trace()], cutoff);
  // Keep the event loop alive to exercise AbortSignal.timeout against a noncooperative provider.
  const keepAlive = setInterval(() => {}, 100);
  try { await engine.runNext(new AbortController().signal); } finally { clearInterval(keepAlive); }
  assert.equal((await store.read<OnlineRecord>("records", onlineRecordId(trace())))?.status, "eval_error");
  await engine.discover([trace()], cutoff);
  assert.equal(await engine.runNext(new AbortController().signal), false);
}, { judge: async () => new Promise(() => {}), config: { timeoutMs: 15 } }));

test("restart recovers published results and marks interrupted paid attempts as errors", async () => fixture(async (store, engine) => {
  await engine.discover([trace("saved"), trace("interrupted")], cutoff);
  await engine.runNext(new AbortController().signal);
  const records = await store.list<OnlineRecord>("records");
  const completed = records.find(record => record.status === "completed")!;
  assert.ok(await store.read<OnlineResult>("results", completed.id));
  for (const record of records) await store.write("records", { ...record, status: "running" });
  await engine.recover();
  const recovered = await store.list<OnlineRecord>("records");
  assert.equal(recovered.find(record => record.id === completed.id)?.status, "completed");
  assert.equal(recovered.find(record => record.id !== completed.id)?.status, "eval_error");
}));

test("queue overflow, sampling and oversized evidence are explicit coverage gaps", async () => {
  assert.equal(isSampled("stable", 0), false); assert.equal(isSampled("stable", 1), true);
  assert.equal(isSampled("stable", .5), isSampled("stable", .5));
  await fixture(async (store, engine) => {
    await engine.discover([trace("a"), trace("b")], cutoff);
    const records = await store.list<OnlineRecord>("records");
    assert.equal(records.filter(record => record.status === "queued").length, 1);
    assert.equal(records.filter(record => record.status === "skipped").length, 1);
  }, { config: { maxPending: 1 } });
  await fixture(async (store, engine) => {
    await engine.discover([trace()], cutoff);
    assert.equal((await store.list<OnlineRecord>("records"))[0].status, "eval_error");
    assert.equal(await engine.runNext(new AbortController().signal), false);
  }, { config: { maxTextBytes: 1 } });
});

test("API retries preserve the previous attempt and are idempotent; summaries exclude eval errors from task outcomes", async () => fixture(async (store, engine) => {
  await engine.discover([trace()], cutoff); await engine.runNext(new AbortController().signal);
  const supervisor = new OnlineEvalSupervisor(engine.config);
  const app = express(); app.use(express.json()); app.use(createOnlineRouter(supervisor, store));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  const address = server.address() as { port: number }, base = `http://127.0.0.1:${address.port}`;
  try {
    const response = await fetch(`${base}/api/evals/online`), body = await response.json() as any;
    assert.equal(body.summary.completed, 1); assert.ok(!("assessment" in body.records[0]));
    const requestId = "f02b1942-aebb-4d47-93cb-a900774b7732";
    for (let i = 0; i < 2; i++) {
      const retry = await fetch(`${base}/api/evals/online/${body.records[0].id}/retry`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId }) });
      assert.equal(retry.status, 202);
    }
    assert.equal((await store.list("records")).length, 2);
    assert.equal((await store.read<OnlineRecord>("records", body.records[0].id))?.status, "completed");
    assert.equal((await fetch(`${base}/api/evals/online?agentId=bad`)).status, 400);
    assert.equal((await fetch(`${base}/api/evals/online/missing`)).status, 404);
    const summary = onlineSummary([{ ...body.records[0], status: "eval_error", verdicts: undefined }]);
    assert.equal(summary.completed, 0); assert.equal(summary.states.eval_error, 1);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}));

test("online cohorts separate efforts for the same deployment, prompt and judge", async () => fixture(async (store, engine) => {
  const traces = (["low", "high", undefined] as const).map(reasoningEffort => trace(reasoningEffort ?? "legacy", {
    llmSteps: [{
      stepNumber: 1, timestamp: now().toISOString(), finishReason: "stop", requestModel: "shared",
      reasoningEffort, text: "On it.", toolCalls: [], systemMessages: ["unchanged instructions"],
    }],
  }));
  await engine.discover(traces, cutoff);
  for (const _ of traces) assert.equal(await engine.runNext(new AbortController().signal), true);
  const { cohorts } = onlineSummary(await store.list<OnlineRecord>("records"));
  assert.equal(cohorts.length, 3);
  assert.equal(new Set(cohorts.map(cohort => cohort.promptVersion)).size, 1);
  assert.equal(new Set(cohorts.map(cohort => cohort.judgeModel)).size, 1);
  assert.deepEqual(new Set(cohorts.map(cohort => cohort.model)), new Set([
    '{"model":"shared","reasoningEffort":"low"}',
    '{"model":"shared","reasoningEffort":"high"}',
    "shared",
  ]));
}));

test("calibration includes paired guard-preference examples, wrong-device routing and timed-phase failures", () => {
  const realtime = calibrationReferenceAssessments("realtime"), scheduling = calibrationReferenceAssessments("scheduled_task");
  assert.equal(realtime.find(reference => reference.id === "LOG-R2")?.expected[0], "pass");
  assert.equal(realtime.find(reference => reference.id === "LOG-R3")?.expected[0], "fail");
  assert.equal(realtime.find(reference => reference.id === "LOG-R1")?.expected[0], "fail");
  assert.equal(scheduling.find(reference => reference.id === "LOG-S1")?.expected[0], "fail");
  assert.equal(scheduling.find(reference => reference.id === "LOG-S2")?.expected[0], "fail");
});
