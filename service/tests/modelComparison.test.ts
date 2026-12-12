import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compareModels, type ModelComparison } from "../src/evals/compare";
import { EvalStore } from "../src/evals/store";
import type { AgentAdapter, Assessment, Judge } from "../src/evals/types";

process.env.AZURE_OPENAI_RESOURCE_NAME = "comparison-default";

const scenarios = ["first", "second"].map(id => ({ id, version: "1", request: id, expectations: "Fixture state determines fulfillment", initial: { clock: "fixed", count: 0 }, context: { task: id, target: "fixture", app: "fixture", startingState: "fixture" } }));
const judge: Judge = async (assessment, groups) => {
  assert.equal(groups.length, 0, "Judge grouping context must not change after grading the first model");
  const item = { verdict: "pass" as const, reason: "Synthetic observation", evidenceIds: ["e1"] };
  return { grade: { task: item, handling: item, reporting: item, recovery: item,
    steps: [{ ...item, objective: "fixture_ready", startingState: "fixture", alreadySatisfied: false }], gaps: [], context: assessment.context! } };
};
async function fixture(work: (store: EvalStore) => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "paired-evals-"));
  try { await work(new EvalStore(directory)); } finally { await rm(directory, { recursive: true, force: true }); }
}
function adapter(model: string, calls: string[]): AgentAdapter {
  return { id: "tv", version: "fixture", model, promptVersion: "same-prompt-tools", scenarios: structuredClone(scenarios),
    async execute(scenario): Promise<Assessment> {
      assert.equal((scenario.initial as { count: number }).count, 0);
      calls.push(`${model}:${scenario.id}`);
      return { agentId: "tv", mode: "simulated", request: scenario.request, model, startedAt: new Date().toISOString(), finalResponse: "Done", coverage: "complete", context: scenario.context,
        taskAssertion: (scenario.id === "first") === (model === "candidate"), evidence: [{ id: "e1", kind: "assertion", text: "Independent simulator state" }] };
    } };
}

test("controlled comparisons preserve paired fixtures, alternate order and hold judge context fixed", async () => fixture(async store => {
  const calls: string[] = [];
  const report = await compareModels({ agentId: "tv", baselineModel: "baseline", candidateModel: "candidate", repeats: 2 }, store,
    { createAdapter: async model => adapter(model, calls), judge, judgeModel: "judge", graderVersion: "grader" }, new AbortController().signal);
  assert.equal(report.status, "completed");
  assert.deepEqual(report.pairs.map(pair => pair.outcome), ["improved", "regressed", "improved", "regressed"]);
  assert.deepEqual(calls, ["baseline:first", "candidate:first", "candidate:second", "baseline:second", "candidate:first", "baseline:first", "baseline:second", "candidate:second"]);
  assert.ok((await store.read<ModelComparison>("model-comparisons", report.id))?.finishedAt);
  assert.equal(await store.workerIsActive(), false); assert.equal(await store.submissionIsActive(), false);
}));

test("different prompts or fixtures fail before either model is called", async () => fixture(async store => {
  const calls: string[] = [];
  await assert.rejects(compareModels({ agentId: "tv", baselineModel: "baseline", candidateModel: "candidate" }, store,
    { createAdapter: async model => ({ ...adapter(model, calls), promptVersion: model }), judge, judgeModel: "judge", graderVersion: "grader" }, new AbortController().signal), /identical agent/);
  assert.deepEqual(calls, []);
}));

test("grading errors are incomplete comparisons and never counted as model task failures", async () => fixture(async store => {
  const report = await compareModels({ agentId: "tv", baselineModel: "baseline", candidateModel: "candidate", scenarioIds: ["first"] }, store,
    { createAdapter: async model => adapter(model, []), judge: async () => { throw new Error("Judge unavailable"); }, judgeModel: "judge", graderVersion: "grader" }, new AbortController().signal);
  assert.equal(report.status, "incomplete"); assert.equal(report.pairs[0].outcome, "incomplete");
  assert.equal(report.pairs[0].baselineFulfilled, undefined);
}));

test("comparisons respect an active portal job and never start a parallel worker", async () => fixture(async store => {
  await store.write("jobs", { id: "active", status: "queued", ownerPid: process.pid });
  await assert.rejects(compareModels({ agentId: "tv", baselineModel: "baseline", candidateModel: "candidate" }, store,
    { createAdapter: async model => adapter(model, []), judge, judgeModel: "judge", graderVersion: "grader" }, new AbortController().signal), /Another eval job/);
}));

test("CLI comparisons distinguish resource and effort settings without accepting credentials", async () => fixture(async store => {
  const calls: string[] = [];
  const dependencies = { createAdapter: async (model: string) => adapter(model, calls), judge, judgeModel: "judge", graderVersion: "grader" };
  const baselineModel = '{"model":"shared","resourceName":"east","reasoningEffort":"low"}';
  const candidateModel = '{"model":"shared","resourceName":"west","reasoningEffort":"high"}';
  const compare = (candidate: string) => compareModels({
    agentId: "tv", baselineModel, candidateModel: candidate, scenarioIds: ["first"],
  }, store, dependencies, new AbortController().signal);
  await assert.rejects(compareModels({
    agentId: "tv", baselineModel: "shared",
    candidateModel: JSON.stringify({ model: "shared", resourceName: "COMPARISON-DEFAULT" }),
  }, store, dependencies, new AbortController().signal), /distinct/);
  await assert.rejects(compare('{"resourceName":"EAST","reasoningEffort":"low","model":"shared"}'), /distinct/);
  await assert.rejects(compare('{"model":"shared","apiKey":"secret"}'), /evaluation model/);
  assert.equal((await compare(candidateModel)).status, "completed");
  assert.deepEqual(calls, [baselineModel + ":first", candidateModel + ":first"]);
}));
