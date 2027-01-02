import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import type { ToolDefinition } from "../src/agents/core/agentLoop";
import { runOfflineAgentLoop } from "../src/evals/loop";
import { TrialTelemetry } from "../src/evals/telemetry";
import { configureTestProviders, readModelRequest, toolResponse } from "./helpers/agentFixtures";

configureTestProviders();
const tool: ToolDefinition = {
  type: "function",
  function: { name: "set_fixture_state", description: "Change only local fixture state", inputSchema: z.object({ enabled: z.boolean() }) },
};

test("a one-response offline budget executes its permitted tool just like the production SDK loop", async t => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    readModelRequest(url, init);
    requests++;
    return toolResponse(tool.function.name, { enabled: true }, "last-action");
  });
  let productionState = false;
  const config = { systemPrompt: "Fixture", model: "test-model", maxIterations: 1 };
  const production = createAgentLoop({ ...config, tools: [{ ...tool, execute: async args => {
    productionState = args.enabled as boolean;
    return { toolSuccess: true };
  } }] });
  const session = production.createSession("Enable the fixture");
  const baseline = await production.run(session.id);
  production.deleteSession(session.id);
  assert.equal(productionState, true);
  assert.equal(baseline.type, "error", "A tool effect alone does not establish explicit completion");
  assert.equal(requests, 1);

  requests = 0;
  let fixtureState = false;
  const telemetry = new TrialTelemetry();
  const result = await runOfflineAgentLoop({
    ...config, createLoop: createAgentLoop, tools: [tool], requireInputSchemas: true,
    initialMessage: "Enable the fixture", signal: new AbortController().signal, telemetry,
    record: () => {}, executeTool: async (_name, args) => {
      fixtureState = args.enabled as boolean;
      return { result: { toolSuccess: true, enabled: fixtureState } };
    },
  });
  assert.equal(fixtureState, productionState);
  assert.equal(requests, 1, "The limit must not permit a follow-up model request");
  assert.equal(result.stoppedAtIterationLimit, true);
  assert.equal(result.completionSuccess, undefined);
  assert.equal(result.steps, 1);
  const snapshot = telemetry.finish();
  assert.equal(snapshot.metrics.stopReason, "iteration_limit");
  assert.equal(snapshot.metrics.toolExecutions, 1);
  assert.equal(snapshot.metrics.unexecutedToolCalls, 0);
  assert.equal(snapshot.metrics.completionCalls, 0);
  assert.equal(snapshot.trace.toolCalls[0].status, "completed");
  assert.deepEqual(snapshot.trace.toolCalls[0].result, { toolSuccess: true, enabled: true });
  assert.equal(snapshot.usage.totalTokens, 15);
});

test("final-turn tool failures and cancellation are retained instead of hidden by the cap", async t => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  for (const outcome of ["reported_failure", "thrown_error", "aborted"] as const) await t.test(outcome, async subtest => {
    let requests = 0, executions = 0;
    subtest.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
      readModelRequest(url, init);
      assert.equal(++requests, 1, "No model call is allowed beyond the budget");
      return toolResponse(tool.function.name, { enabled: true }, "last-action");
    });
    const controller = new AbortController(), telemetry = new TrialTelemetry();
    const run = runOfflineAgentLoop({
      createLoop: createAgentLoop, systemPrompt: "Fixture", model: "test-model", maxIterations: 1,
      tools: [tool], requireInputSchemas: true, initialMessage: "Enable the fixture", signal: controller.signal, telemetry,
      record: () => {}, executeTool: async () => {
        executions++;
        if (outcome === "thrown_error") throw new Error("Fixture execution failed");
        if (outcome === "aborted") controller.abort(new Error("Cancelled during final tool"));
        return { result: { toolSuccess: false, observation: "Fixture refused" } };
      },
    });
    if (outcome === "reported_failure") {
      const result = await run;
      assert.equal(result.stoppedAtIterationLimit, true);
      assert.equal(result.completionSuccess, undefined);
    } else await assert.rejects(run, outcome === "aborted" ? /Cancelled during final tool/ : /Fixture execution failed/);
    assert.equal(executions, 1);
    const snapshot = telemetry.finish();
    assert.equal(snapshot.metrics.toolExecutions, 1);
    assert.equal(snapshot.metrics.toolErrors, 1);
    assert.equal(snapshot.trace.toolCalls[0].status, "error");
    assert.equal(snapshot.metrics.unexecutedToolCalls, 0);
  });
});

test("the final allowed turn still rejects extra parallel simulator actions", async t => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    readModelRequest(url, init);
    const first = await toolResponse(tool.function.name, { enabled: true }, "first").json();
    const second = await toolResponse(tool.function.name, { enabled: false }, "second").json();
    return Response.json({ ...first, output: [...first.output, ...second.output] });
  });
  const executions: boolean[] = [], telemetry = new TrialTelemetry();
  const result = await runOfflineAgentLoop({
    createLoop: createAgentLoop, systemPrompt: "Fixture", model: "test-model", maxIterations: 1,
    tools: [tool], oneToolPerTurn: true, requireInputSchemas: true,
    initialMessage: "Enable the fixture", signal: new AbortController().signal, telemetry, record: () => {},
    executeTool: async (_name, args) => { executions.push(args.enabled as boolean); return { result: { toolSuccess: true } }; },
  });
  assert.deepEqual(executions, [true]);
  assert.equal(result.stoppedAtIterationLimit, true);
  const snapshot = telemetry.finish();
  assert.equal(snapshot.metrics.toolExecutions, 1);
  assert.equal(snapshot.metrics.rejectedToolCalls, 1);
  assert.equal(snapshot.metrics.unexecutedToolCalls, 0);
});
