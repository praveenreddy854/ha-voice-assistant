import test from "node:test";
import assert from "node:assert/strict";
import { createLlmJudge } from "../src/evals/judge";
import { EvalGradingError } from "../src/evals/telemetry";
import type { Assessment, Grade } from "../src/evals/types";
import { configureTestProviders, readModelRequest } from "./helpers/agentFixtures";

configureTestProviders();

const fact = { verdict: "pass" as const, reason: "Synthetic observation", evidenceIds: ["e1"] };
function grade(scored: boolean): Grade {
  return {
    task: fact, handling: fact, reporting: fact, recovery: { ...fact, verdict: "not_applicable" },
    steps: [{ ...fact, objective: "request_routed", startingState: "Not yet routed", alreadySatisfied: false }],
    context: { task: "Synthetic task", target: "Fixture", app: "None", startingState: "Initial" }, gaps: [],
    ...(scored ? { scoringAssessment: {
      progress: { level: "complete" as const, reason: "Observed", evidenceIds: ["e1"] }, mistakes: [],
      evidence: Object.fromEntries(["progress", "execution", "reporting"].map(key =>
        [key, { sufficient: true, reason: "Observed", evidenceIds: ["e1"] }])) as NonNullable<Grade["scoringAssessment"]>["evidence"],
    } } : {}),
  };
}
const assessment = (agentId: Assessment["agentId"], mode: Assessment["mode"]): Assessment => ({
  agentId, mode, request: "Synthetic task", model: "fixture", startedAt: "2026-12-31T00:00:00Z",
  coverage: "complete", evidence: [{ id: "e1", kind: "tool", text: "Synthetic observation" }],
});
function response(text: string): Response {
  return Response.json({ id: "fixture", created_at: 1, model: "test-model",
    output: [{ type: "message", id: "m1", role: "assistant", status: "completed",
      content: [{ type: "output_text", text, annotations: [] }] }],
    usage: { input_tokens: 30, output_tokens: 10, input_tokens_details: { cached_tokens: 5 },
      output_tokens_details: { reasoning_tokens: 2 } },
  });
}

test("judge requests strict provider schemas for categorical and recorded TV grading", async t => {
  for (const [agentId, mode] of [["scheduled_task", "simulated"], ["realtime", "recorded"], ["tv", "recorded"]] as const) {
    await t.test(`${agentId}/${mode}`, async subtest => {
      const scored = agentId === "tv";
      let calls = 0;
      subtest.mock.method(globalThis, "fetch", async (url, init) => {
        const request = readModelRequest(url, init) as ReturnType<typeof readModelRequest> & {
          text: { format: { type: string; strict: boolean; schema: {
            properties: { steps: { items: { required: string[] } } }; required: string[];
          } } };
        };
        calls++;
        assert.equal(request.text.format.type, "json_schema");
        assert.equal(request.text.format.strict, true);
        assert.ok(request.text.format.schema.properties.steps.items.required.includes("alreadySatisfied"));
        assert.equal(request.text.format.schema.required.includes("scoringAssessment"), scored);
        return response(JSON.stringify(grade(scored)));
      });
      const judge = await createLlmJudge("test-model");
      const result = await judge(assessment(agentId, mode), [], new AbortController().signal);
      assert.equal(result.grade.task.verdict, "pass");
      assert.equal(result.grade.score?.value, scored ? 100 : undefined);
      assert.deepEqual(result.usage, { inputTokens: 30, outputTokens: 10, totalTokens: 40, cacheReadTokens: 5, reasoningTokens: 2 });
      assert.equal(calls, 1);
    });
  }
});

test("malformed structured grades and invalid citations stay single-attempt grading errors with usage", async t => {
  const missingBoolean = grade(false);
  delete (missingBoolean.steps[0] as Partial<Grade["steps"][number]>).alreadySatisfied;
  const invalidCitation = grade(false);
  invalidCitation.task = { ...fact, evidenceIds: ["missing"] };
  for (const [name, text] of [["missing required boolean", JSON.stringify(missingBoolean)],
    ["invalid JSON", "not valid JSON"], ["invalid evidence citation", JSON.stringify(invalidCitation)],
    ["empty incomplete output", ""]] as const) {
    await t.test(name, async subtest => {
      let calls = 0;
      subtest.mock.method(globalThis, "fetch", async (url, init) => {
        readModelRequest(url, init); calls++;
        if (name === "empty incomplete output") {
          const incomplete = await response(text).json();
          return Response.json({ ...incomplete, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
        }
        return response(text);
      });
      const judge = await createLlmJudge("test-model");
      await assert.rejects(judge(assessment("scheduled_task", "simulated"), [], new AbortController().signal), error => {
        assert.ok(error instanceof EvalGradingError);
        assert.deepEqual(error.usage, { inputTokens: 30, outputTokens: 10, totalTokens: 40, cacheReadTokens: 5, reasoningTokens: 2 });
        return true;
      });
      assert.equal(calls, 1);
    });
  }
});
