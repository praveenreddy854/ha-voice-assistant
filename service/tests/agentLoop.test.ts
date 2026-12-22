import assert from "node:assert/strict";
import test from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import type { ToolDefinition } from "../src/agents/core/agentLoop";

// The real SDK runs against an in-process model; no Azure credentials or network
// access are needed even though the service initializes its default provider.
process.env.AZURE_OPENAI_RESOURCE_NAME_EUS ??= "agent-loop-test";
process.env.AZURE_OPENAI_API_KEY_EUS ??= "agent-loop-test";

type ModelResult = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>;

test("screenshot continuations share a total iteration budget and monotonic telemetry step numbers", async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const model = new MockLanguageModelV4({ doGenerate: [
    toolCall("screen-1", "get_latest_screenshot"), toolCall("move", "navigate"),
    toolCall("screen-2", "get_latest_screenshot"), toolCall("extra", "navigate"),
  ] });
  const steps: number[] = [];
  const loop = createAgentLoop({ systemPrompt: "Test", model: "test", maxIterations: 3,
    onStepFinish: event => { steps.push(event.stepNumber); },
    tools: [
      { type: "function", function: { name: "get_latest_screenshot", parameters: { type: "object", properties: {} } } },
      { type: "function", function: { name: "navigate", parameters: { type: "object", properties: {} } }, execute: async () => "moved" },
    ],
  }, () => model);
  const session = loop.createSession("Open app");
  assert.equal((await loop.run(session.id)).type, "tool_calls");
  assert.equal((await loop.submitToolResults(session.id, [{ toolName: "get_latest_screenshot", toolCallId: "screen-1", result: "image" }])).type, "tool_calls");
  const exhausted = await loop.submitToolResults(session.id, [{ toolName: "get_latest_screenshot", toolCallId: "screen-2", result: "image" }]);
  assert.equal(exhausted.type, "error"); assert.match(exhausted.error!, /iteration limit/);
  assert.equal(model.doGenerateCalls.length, 3); assert.deepEqual(steps, [1, 2, 3]);
});

for (const reason of ["length", "stop"] as const) test(`${reason} without complete_task never fabricates successful completion`, async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const result = toolCall("unused", "complete_task");
  result.content = [{ type: "text", text: reason === "stop" ? "" : "partial output" }];
  result.finishReason = { unified: reason, raw: undefined };
  const model = new MockLanguageModelV4({ doGenerate: [result] });
  const loop = createAgentLoop({ systemPrompt: "Test", model: "test", tools: [] }, () => model);
  const output = await loop.run(loop.createSession("Do task").id);
  assert.equal(output.type, "error"); assert.equal(output.success, undefined);
});

for (const message of ["", " \n\t", undefined, null, 42]) test(`invalid completion message ${JSON.stringify(message)} cannot fabricate success`, async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const model = new MockLanguageModelV4({ doGenerate: [toolCall("empty", "complete_task", { success: true, message })] });
  const loop = createAgentLoop({ systemPrompt: "Test", model: "test", tools: [] }, () => model);
  const result = await loop.run(loop.createSession("Acknowledge a follow-up").id);
  assert.equal(result.type, "error");
  assert.notEqual(result.success, true);
  assert.doesNotMatch(result.message || "", /Task completed|Done/);
});

for (const success of [true, false]) test(`valid completion preserves exact reply and success=${success}`, async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const message = success ? "On it." : "The request was rejected.";
  const model = new MockLanguageModelV4({ doGenerate: [toolCall("valid", "complete_task", { success, message })] });
  const loop = createAgentLoop({ systemPrompt: "Test", model: "test", tools: [] }, () => model);
  const result = await loop.run(loop.createSession("Do task").id);
  assert.equal(result.type, "complete");
  assert.equal(result.message, message);
  assert.equal(result.success, success);
});

test("an empty completion after an accepted action does not replay the action or invent success", async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const model = new MockLanguageModelV4({ doGenerate: [
    toolCall("action", "start_job"), toolCall("empty", "complete_task", { success: true, message: "" }),
  ] });
  let actions = 0;
  const loop = createAgentLoop({ systemPrompt: "Test", model: "test", tools: [{
    type: "function", function: { name: "start_job", parameters: { type: "object", properties: {} } },
    execute: async () => { actions++; return { accepted: true }; },
  }] }, () => model);
  const result = await loop.run(loop.createSession("Start the job").id);
  assert.equal(result.type, "error");
  assert.equal(actions, 1);
  assert.equal(model.doGenerateCalls.length, 2);
  assert.doesNotMatch(result.message || "", /Task completed|Done/);
});

test("an invalid completion at the step limit fails instead of requesting external input", async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const malformed = toolCall("invalid", "complete_task");
  malformed.content = [{ type: "tool-call", toolCallId: "invalid", toolName: "complete_task", input: "{" }];
  const model = new MockLanguageModelV4({ doGenerate: [malformed] });
  const loop = createAgentLoop({ systemPrompt: "Test", model: "test", tools: [], maxIterations: 1 }, () => model);
  const result = await loop.run(loop.createSession("Do task").id);
  assert.equal(result.type, "error");
  assert.equal(result.toolCalls, undefined);
  assert.equal(model.doGenerateCalls.length, 1);
});

for (const fails of [false, true]) test(`an automatic tool ${fails ? "failure" : "result"} at the step limit is not returned for external execution`, async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const model = new MockLanguageModelV4({ doGenerate: [toolCall("action", "start_job")] });
  let actions = 0;
  const loop = createAgentLoop({ systemPrompt: "Test", model: "test", maxIterations: 1, tools: [{
    type: "function", function: { name: "start_job", parameters: { type: "object", properties: {} } },
    execute: async () => { actions++; if (fails) throw new Error("Synthetic tool failure"); return { accepted: true }; },
  }] }, () => model);
  const result = await loop.run(loop.createSession("Start job").id);
  assert.equal(result.type, "error");
  assert.equal(result.toolCalls, undefined);
  assert.equal(actions, 1);
  assert.equal(model.doGenerateCalls.length, 1);
});

test("mixed SDK rejection and external input return only the valid unresolved call", async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const response = toolCall("screen", "get_latest_screenshot");
  response.content.unshift({ type: "tool-call", toolCallId: "invalid", toolName: "complete_task", input: "{" });
  const model = new MockLanguageModelV4({ doGenerate: [response] });
  const loop = createAgentLoop({ systemPrompt: "Test", model: "test", maxIterations: 1, tools: [{
    type: "function", function: { name: "get_latest_screenshot", parameters: { type: "object", properties: {} } },
  }] }, () => model);
  const result = await loop.run(loop.createSession("Inspect screen").id);
  assert.equal(result.type, "tool_calls");
  assert.deepEqual(result.toolCalls?.map(call => call.id), ["screen"]);
});

for (const message of ["", " \n\t", undefined, null, 42]) {
  for (const success of [true, false]) test(`invalid message ${JSON.stringify(message)} does not suppress a valid same-response completion (${success})`, async () => {
    const { createAgentLoop } = await import("../src/agents/core/agentLoop");
    const reply = success ? "On it." : "The request was rejected.";
    const response = toolCall("invalid", "complete_task", { success: true, message });
    response.content.push(...toolCall("valid", "complete_task", { success, message: reply }).content);
    const model = new MockLanguageModelV4({ doGenerate: [response] });
    const loop = createAgentLoop({ systemPrompt: "Test", model: "test", maxIterations: 1, tools: [] }, () => model);
    const result = await loop.run(loop.createSession("Do task").id);
    assert.equal(result.type, "complete");
    assert.equal(result.message, reply);
    assert.equal(result.success, success);
    assert.equal(result.completionToolCallId, "valid");
    assert.equal(model.doGenerateCalls.length, 1);
  });

  test(`invalid message ${JSON.stringify(message)} does not suppress or accompany a same-response screenshot request`, async () => {
    const { createAgentLoop } = await import("../src/agents/core/agentLoop");
    const response = toolCall("invalid", "complete_task", { success: true, message });
    response.content.push(...toolCall("screen", "get_latest_screenshot").content);
    const model = new MockLanguageModelV4({ doGenerate: [response,
      toolCall("valid", "complete_task", { success: true, message: "Screen inspected." }),
    ] });
    const loop = createAgentLoop({ systemPrompt: "Test", model: "test", maxIterations: 2, tools: [{
      type: "function", function: { name: "get_latest_screenshot", parameters: { type: "object", properties: {} } },
    }] }, () => model);
    const session = loop.createSession("Inspect screen");
    const result = await loop.run(session.id);
    assert.equal(result.type, "tool_calls");
    assert.deepEqual(result.toolCalls?.map(call => call.id), ["screen"]);
    assert.equal(model.doGenerateCalls.length, 1);
    const resumed = await loop.submitToolResults(session.id, [{
      toolName: "get_latest_screenshot", toolCallId: "screen", result: "Screen observed",
    }]);
    assert.equal(resumed.type, "complete");
    assert.equal(resumed.message, "Screen inspected.");
    assert.equal(model.doGenerateCalls.length, 2);
    const resumedHistory = toolHistory(model.doGenerateCalls[1].prompt);
    assert.equal(resumedHistory.filter(entry => entry === "tool-result:invalid").length, 1);
    assert.equal(resumedHistory.filter(entry => entry === "tool-result:screen").length, 1);
  });
}

for (const message of ["", " \n\t", undefined, null, 42]) {
  test(`rejected valid completion resumes with invalid sibling ${JSON.stringify(message)} paired once`, async () => {
    const { createAgentLoop } = await import("../src/agents/core/agentLoop");
    const response = toolCall("invalid", "complete_task", { success: true, message });
    response.content.push(...toolCall("proposed", "complete_task", { success: true, message: "Proposed completion." }).content);
    const model = new MockLanguageModelV4({ doGenerate: [response,
      toolCall("research", "research_command"),
      toolCall("done", "complete_task", { success: true, message: "Research complete." }),
    ] });
    let researchCalls = 0;
    const loop = createAgentLoop({ systemPrompt: "Test", model: "test", maxIterations: 3, tools: [{
      type: "function", function: { name: "research_command", parameters: { type: "object", properties: {} } },
      execute: async () => { researchCalls++; return "Research complete"; },
    }] }, () => model);
    const session = loop.createSession("Complete required command research first");
    const proposed = await loop.run(session.id);
    assert.equal(proposed.type, "complete");
    assert.equal(proposed.completionToolCallId, "proposed");
    const resumed = await loop.submitToolResults(session.id, [{
      toolName: "complete_task", toolCallId: proposed.completionToolCallId!,
      result: { success: false, completion_rejected: true, observation: "Required research is pending" },
    }]);
    assert.equal(resumed.type, "complete");
    assert.equal(resumed.message, "Research complete.");
    assert.equal(resumed.completionToolCallId, "done");
    assert.equal(researchCalls, 1);
    assert.equal(model.doGenerateCalls.length, 3);
    for (const request of model.doGenerateCalls.slice(1)) {
      const history = toolHistory(request.prompt);
      for (const id of ["invalid", "proposed"]) {
        assert.equal(history.filter(entry => entry === `tool-call:${id}`).length, 1);
        assert.equal(history.filter(entry => entry === `tool-result:${id}`).length, 1);
      }
    }
  });
}

test("a rejected completion pairs a redundant valid sibling without overwriting the selected result", async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const response = toolCall("proposed", "complete_task", { success: true, message: "First proposal." });
  response.content.push(...toolCall("extra", "complete_task", { success: false, message: "Other proposal." }).content);
  const model = new MockLanguageModelV4({ doGenerate: [response,
    toolCall("done", "complete_task", { success: false, message: "Required check failed." }),
  ] });
  const loop = createAgentLoop({ systemPrompt: "Test", model: "test", maxIterations: 2, tools: [] }, () => model);
  const session = loop.createSession("Do task");
  const proposed = await loop.run(session.id);
  assert.equal(proposed.completionToolCallId, "proposed");
  const resumed = await loop.submitToolResults(session.id, [{
    toolName: "complete_task", toolCallId: "proposed", result: { completion_rejected: true },
  }]);
  assert.equal(resumed.type, "complete");
  assert.equal(resumed.success, false);
  assert.equal(resumed.message, "Required check failed.");
  const history = toolHistory(model.doGenerateCalls[1].prompt);
  for (const id of ["proposed", "extra"]) {
    assert.equal(history.filter(entry => entry === `tool-result:${id}`).length, 1);
  }
});

function toolCall(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown> = {}
): ModelResult {
  return {
    content: [{ type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls", raw: undefined },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  };
}

function toolHistory(messages: ReadonlyArray<{ content: unknown }>): string[] {
  return messages.flatMap(({ content }) =>
    Array.isArray(content)
      ? content.flatMap((part) =>
          part.type === "tool-call" || part.type === "tool-result"
            ? [`${part.type}:${part.toolCallId}`]
            : []
        )
      : []
  );
}

for (const observe of [false, true]) test(`keeps all automatic tool history exactly once through two screenshot continuations (${observe ? "with" : "without"} middleware)`, async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const model = new MockLanguageModelV4({
    doGenerate: [
      toolCall("skill-1", "load_skill"),
      toolCall("state-1", "get_device_state"),
      toolCall("screen-1", "get_latest_screenshot"),
      toolCall("navigate-1", "navigate"),
      toolCall("screen-2", "get_latest_screenshot"),
      toolCall("complete-1", "complete_task", {
        success: false,
        message: "The requested screen could not be verified.",
      }),
    ],
  });
  const executed: string[] = [];
  const tools: ToolDefinition[] = ["load_skill", "get_device_state", "navigate"].map(
    (name) => ({
      type: "function",
      function: { name, parameters: { type: "object", properties: {} } },
      execute: async () => {
        executed.push(name);
        return { observation: `${name} result retained`, toolSuccess: true };
      },
    })
  );
  tools.push({
    type: "function",
    function: {
      name: "get_latest_screenshot",
      parameters: { type: "object", properties: {} },
    },
  });
  let observedCalls = 0;
  const loop = createAgentLoop(
    {
      systemPrompt: "Test tool history.", model: "history-test", tools, maxIterations: 8,
      modelMiddleware: observe ? {
        specificationVersion: "v4",
        async wrapGenerate({ doGenerate }) {
          observedCalls++;
          return doGenerate();
        },
      } : undefined,
    },
    () => model
  );
  const session = loop.createSession("Open the app home screen.");
  const firstHistory = [
    "tool-call:skill-1", "tool-result:skill-1",
    "tool-call:state-1", "tool-result:state-1",
    "tool-call:screen-1",
  ];
  // A small local PNG exercises the same tool-result + user-image continuation.
  const imageBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";

  try {
    const first = await loop.run(session.id);
    assert.equal(first.type, "tool_calls");
    assert.equal(first.toolCalls?.[0].id, "screen-1");
    assert.deepEqual(toolHistory(loop.getMessages(session.id)), firstHistory);

    const second = await loop.submitToolResults(session.id, [{
      toolCallId: "screen-1", toolName: "get_latest_screenshot",
      result: "First screenshot received.", imageBase64, imageContentType: "image/png",
    }]);
    assert.equal(second.type, "tool_calls");
    assert.equal(second.toolCalls?.[0].id, "screen-2");
    // Inspect the actual next provider request, not just the local session store.
    assert.deepEqual(toolHistory(model.doGenerateCalls[3].prompt), [
      ...firstHistory, "tool-result:screen-1",
    ]);
    const firstResumePrompt = JSON.stringify(model.doGenerateCalls[3].prompt);
    assert.match(firstResumePrompt, /load_skill result retained/);
    assert.match(firstResumePrompt, /get_device_state result retained/);
    assert.match(firstResumePrompt, /First screenshot received/);
    const secondHistory = [
      ...firstHistory, "tool-result:screen-1",
      "tool-call:navigate-1", "tool-result:navigate-1", "tool-call:screen-2",
    ];
    assert.deepEqual(toolHistory(loop.getMessages(session.id)), secondHistory);

    const completed = await loop.submitToolResults(session.id, [{
      toolCallId: "screen-2", toolName: "get_latest_screenshot",
      result: "Second screenshot received.", imageBase64, imageContentType: "image/png",
    }]);
    assert.equal(completed.type, "complete");
    assert.equal(completed.success, false);
    assert.equal(completed.completionToolCallId, "complete-1");
    assert.deepEqual(toolHistory(model.doGenerateCalls[5].prompt), [
      ...secondHistory, "tool-result:screen-2",
    ]);
    const secondResumePrompt = JSON.stringify(model.doGenerateCalls[5].prompt);
    assert.match(secondResumePrompt, /load_skill result retained/);
    assert.match(secondResumePrompt, /get_device_state result retained/);
    assert.match(secondResumePrompt, /navigate result retained/);
    assert.match(secondResumePrompt, /First screenshot received/);
    assert.match(secondResumePrompt, /Second screenshot received/);
    assert.deepEqual(toolHistory(loop.getMessages(session.id)), [
      ...secondHistory, "tool-result:screen-2", "tool-call:complete-1",
    ]);
    assert.deepEqual(executed, ["load_skill", "get_device_state", "navigate"]);
    assert.equal(model.doGenerateCalls.length, 6);
    assert.equal(observedCalls, observe ? 6 : 0);
    assert.equal(
      loop.getMessages(session.id).filter((message) =>
        Array.isArray(message.content) && message.content.some((part) => part.type === "image")
      ).length,
      2
    );
  } finally {
    loop.deleteSession(session.id);
  }
});

for (const required of [false, true]) test(`provider tool calls are ${required ? "required for voice" : "automatic by default"} through the completion handoff`, async () => {
  const { createAgentLoop } = await import("../src/agents/core/agentLoop");
  const model = new MockLanguageModelV4({ doGenerate: [
    toolCall("route-1", "route_request"),
    toolCall("complete-1", "complete_task", { success: true, message: "On it." }),
  ] });
  let routes = 0;
  const loop = createAgentLoop({
    systemPrompt: "Route once, then acknowledge using complete_task.", model: "test", maxIterations: 3,
    ...(required ? { requireToolCall: true } : {}),
    tools: [{ type: "function", function: { name: "route_request", parameters: { type: "object", properties: {} } },
      execute: async () => { routes++; return { accepted: true, jobId: "synthetic-job" }; } }],
  }, () => model);
  const session = loop.createSession("Move the test camera");
  try {
    const result = await loop.run(session.id);
    assert.equal(result.type, "complete");
    assert.equal(result.message, "On it.");
    assert.equal(routes, 1, "finalization does not replay the routed action");
    assert.equal(model.doGenerateCalls.length, 2);
    for (const call of model.doGenerateCalls) {
      assert.deepEqual(call.toolChoice, { type: required ? "required" : "auto" });
    }
  } finally { loop.deleteSession(session.id); }
});
