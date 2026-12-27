import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { APICallError } from "ai";
import { configureTestProviders } from "./helpers/agentFixtures";
import { MODEL_CATALOG } from "../src/modelCatalog";
import { localDay } from "../src/evals/analytics";
import { modelConfigurationError } from "../src/evals/modelConfiguration";
import { evalAgents } from "../src/evals/registry";
import { EvalRunner } from "../src/evals/runner";
import { EvalStore } from "../src/evals/store";
import { EvalExecutionError } from "../src/evals/telemetry";
import { EVAL_AGENT_IDS, type AgentAdapter, type Assessment, type EvalAlert, type EvalBatch, type EvalRun, type Grade, type Scenario, type Verdict } from "../src/evals/types";
import { runWorker, type EvalJob } from "../src/evals/worker";

configureTestProviders();

const context = { task: "fixture", target: "fixture", app: "none", startingState: "initial" };
const scenarios: Scenario[] = ["one", "two", "three"].map(id => ({ id, version: "1", request: id, context, expectations: "Fixture only", initial: null }));
const assessment = (scenario: Scenario): Assessment => ({
  agentId: "tv", mode: "simulated", request: scenario.request, finalResponse: "Done", startedAt: new Date().toISOString(),
  durationMs: 100, model: "assessed-model", promptVersion: "prompt", coverage: "complete", context, evidence: [{ id: "e1", kind: "initial", text: "Fixture" }],
});
const grade = (verdict: Verdict = "pass"): Grade => {
  const item = { verdict, reason: "Fixture", evidenceIds: ["e1"] };
  return { task: item, handling: item, reporting: item, recovery: item, steps: [], context, gaps: [] };
};
const hostname = "private-resource.openai.azure.com";
const providerError = (statusCode: number | undefined, code: string | undefined, message = `Provider text for ${hostname}`) => new APICallError({
  message, statusCode, url: `https://${hostname}/openai/v1/responses`, requestBodyValues: {}, data: { error: { code, message } },
});
const missing = () => providerError(404, "DeploymentNotFound");
const rejected = () => providerError(401, "401");
const adapterFor = (execute: AgentAdapter["execute"] = async scenario => assessment(scenario)): AgentAdapter =>
  ({ id: "tv", version: "adapter", scenarios, model: "assessed-model", promptVersion: "prompt", execute });
const signal = new AbortController().signal;

async function withStore(work: (store: EvalStore) => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "eval-model-configuration-"));
  try { await work(new EvalStore(directory)); } finally { await rm(directory, { recursive: true, force: true }); }
}

test("only unambiguous provider configuration errors are classified", () => {
  for (const [error, expected] of [
    [missing(), "missing_deployment"],
    [providerError(404, "model_not_found"), "missing_deployment"],
    [rejected(), "rejected_credentials"],
    [providerError(403, "AuthenticationTypeDisabled"), "rejected_credentials"],
    [providerError(400, "OperationNotSupported"), "unsupported_api"],
    [providerError(400, "BadRequest", "API version not supported"), "unsupported_api"],
    [providerError(404, "404", "Resource not found"), "unsupported_api"],
    [new EvalExecutionError(missing(), assessment(scenarios[0])), "missing_deployment"],
    [providerError(403, "403"), undefined],
    [providerError(404, "404", "Item not found"), undefined],
    [providerError(400, "content_filter"), undefined],
    [providerError(408, undefined), undefined],
    [providerError(429, "too_many_requests"), undefined],
    [providerError(500, "DeploymentNotFound"), undefined],
    [providerError(undefined, undefined, "read ECONNRESET"), undefined],
    [new Error("DeploymentNotFound 404"), undefined],
    [new DOMException("Timed out", "TimeoutError"), undefined],
  ] as const) assert.equal(modelConfigurationError(error), expected, String(error));
});

for (const [role, failingModel, error, cause] of [
  ["judge", "judge-model", missing, /^Eval batch stopped: the judge model deployment "judge-model" was not found\./],
  ["assessed", "assessed-model", rejected, /^Eval batch stopped: the credentials for the assessed model deployment "assessed-model" were rejected\./],
] as const) {
  test(`a broken ${role} model runs zero scenarios and records one safe cause`, () => withStore(async store => {
    let executions = 0, judgments = 0;
    const runner = new EvalRunner(store, async () => { judgments++; return { grade: grade() }; }, "judge-model", "grader");
    const adapter = adapterFor(async scenario => { executions++; return assessment(scenario); });
    const batch = await runner.simulated(adapter, signal, {
      scheduledDay: "2026-09-13", checkModel: async model => { if (model === failingModel) throw error(); },
    });
    assert.equal(executions, 0); assert.equal(judgments, 0);
    assert.equal(batch.status, "incomplete");
    assert.match(batch.error!, cause);
    assert.ok(!batch.error!.includes(hostname));
    assert.deepEqual(batch.runIds, []);
    assert.deepEqual((await store.read<EvalBatch>("batches", batch.id))?.notRunScenarioIds, ["one", "two", "three"]);
    assert.equal((await store.list("runs")).length, 0); assert.equal((await store.list("summaries")).length, 0);
    assert.deepEqual((await store.list<EvalAlert>("alerts")).map(alert => alert.message), [batch.error]);
  }));
}

test("transient check, execution and grading errors keep every scenario running", () => withStore(async store => {
  let executions = 0, judgments = 0;
  const runner = new EvalRunner(store, async () => {
    if (++judgments === 1) throw providerError(429, "too_many_requests");
    return { grade: grade() };
  }, "judge-model", "grader");
  const adapter = adapterFor(async scenario => {
    if (++executions === 1) throw new EvalExecutionError(providerError(undefined, undefined, "read ECONNRESET"), assessment(scenario));
    return assessment(scenario);
  });
  const batch = await runner.simulated(adapter, signal, { checkModel: async () => { throw new DOMException("Timed out", "TimeoutError"); } });
  const runs = await Promise.all(batch.runIds.map(id => store.read<EvalRun>("runs", id)));
  assert.deepEqual(runs.map(run => run?.status), ["execution_error", "grading_error", "completed"]);
  assert.equal(batch.error, undefined); assert.equal(batch.notRunScenarioIds, undefined);
}));

test("a configuration error mid-batch stops the remaining scenarios for either role", async () => {
  for (const role of ["judge", "assessed"] as const) await withStore(async store => {
    const fail = (scenario: string) => scenario === "two";
    const runner = new EvalRunner(store, async input => {
      if (role === "judge" && fail(input.request)) throw missing();
      return { grade: grade() };
    }, "judge-model", "grader");
    const batch = await runner.simulated(adapterFor(async scenario => {
      if (role === "assessed" && fail(scenario.id)) throw new EvalExecutionError(rejected(), assessment(scenario));
      return assessment(scenario);
    }), signal, { scheduledDay: "2026-09-13" });
    const runs = await Promise.all(batch.runIds.map(id => store.read<EvalRun>("runs", id)));
    assert.deepEqual(runs.map(run => run?.status), ["completed", role === "judge" ? "grading_error" : "execution_error"]);
    assert.deepEqual(batch.notRunScenarioIds, ["three"]);
    assert.ok(batch.error!.includes(`${role} model deployment "${role}-model"`));
  });
});

test("a configuration error in a confirmation attempt stops the batch and keeps the original result", () => withStore(async store => {
  for (const day of ["2026-09-10", "2026-09-11", "2026-09-12"]) await store.saveRun({
    id: `prior-${day}`, batchId: "prior", agentId: "tv", mode: "simulated", attempt: "scheduled", scenarioId: "one", scenarioVersion: "1",
    adapterVersion: "adapter", graderVersion: "grader", judgeModel: "judge-model", scheduledDay: day, assessedAt: `${day}T12:00:00Z`,
    gradedAt: `${day}T12:00:00Z`, status: "completed", durationMs: 100, grade: grade(),
  });
  let judgments = 0;
  const runner = new EvalRunner(store, async () => {
    if (++judgments === 2) throw missing();
    return { grade: grade("fail") };
  }, "judge-model", "grader");
  const batch = await runner.simulated(adapterFor(), signal, { scheduledDay: "2026-09-13" });
  assert.equal(batch.runIds.length, 2);
  assert.equal((await store.read<EvalRun>("runs", batch.runIds[0]))?.comparison?.confirmation, "incomplete");
  assert.deepEqual(batch.notRunScenarioIds, ["two", "three"]);
  assert.match(batch.error!, /judge model deployment "judge-model" was not found/);
}));

function mockProvider(t: TestContext, respond: (model: string, text: string) => Response) {
  const original = { fetch: globalThis.fetch, request: http.request, get: http.get, secureRequest: https.request, secureGet: https.get };
  t.after(() => {
    globalThis.fetch = original.fetch; http.request = original.request; http.get = original.get;
    https.request = original.secureRequest; https.get = original.secureGet;
  });
  t.mock.method(console, "error", () => {});
  globalThis.fetch = async (_url, init) => { const body = String(init?.body); return respond((JSON.parse(body) as { model: string }).model, body); };
}
const reply = () => Response.json({ id: "check", created_at: 1, model: "test", output: [], usage: { input_tokens: 1, output_tokens: 1 } });

test("the worker stops on a missing judge deployment after one provider request", t => withStore(async store => {
  const requests: string[] = [];
  mockProvider(t, model => {
    requests.push(model);
    return Response.json({ error: { code: "DeploymentNotFound", message: "The API deployment for this resource does not exist." } }, { status: 404 });
  });
  const job: EvalJob = { id: "missing-judge", agentId: "tv", mode: "simulated", scheduledDay: localDay() };
  await assert.rejects(runWorker(job, store), /judge model deployment .* was not found/);
  assert.deepEqual(requests, [MODEL_CATALOG.offlineJudge.model]);
  assert.equal((await store.list("runs")).length, 0);
  const [batch] = await store.list<EvalBatch>("batches");
  assert.equal(batch.notRunScenarioIds?.length, (await evalAgents.tv.scenarios()).length);
  assert.equal((await store.read<EvalJob>("jobs", job.id))?.error, batch.error);
  assert.equal(batch.scheduledDay, localDay());
}));

for (const agentId of EVAL_AGENT_IDS) {
  test(`${agentId} preserves a rejected credential from its model loop so the batch stops`, t => withStore(async store => {
    // The check succeeds, then the credential is rejected during the first scenario.
    mockProvider(t, (_model, body) => body.includes("Reply OK.") ? reply()
      : Response.json({ error: { code: "401", message: "Access denied due to invalid subscription key" } }, { status: 401 }));
    const ids = (await evalAgents[agentId].scenarios()).slice(0, 2).map(scenario => scenario.id);
    const job: EvalJob = { id: `rejected-${agentId}`, agentId, mode: "simulated", scenarioIds: ids, model: "assessed-model" };
    await assert.rejects(runWorker(job, store), /credentials for the assessed model deployment "assessed-model" were rejected/);
    const [batch] = await store.list<EvalBatch>("batches"), runs = await store.list<EvalRun>("runs");
    assert.deepEqual(runs.map(run => [run.scenarioId, run.status, run.configurationError]), [[ids[0], "execution_error", "rejected_credentials"]]);
    assert.ok(runs[0].assessment, "partial telemetry is retained");
    assert.deepEqual(batch.notRunScenarioIds, [ids[1]]);
  }));
}
