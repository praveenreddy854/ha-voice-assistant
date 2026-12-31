import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import type { AgentLoopConfig } from "../src/agents/core/agentLoop";
import type { HAActionReview, HAAuthorizer } from "../src/assistantPolicy";
import type { TextAssistantRunOptions } from "../src/textAssistant";

const requireModule = createRequire(__filename);

function assistantFixture(
  command: string,
  toolName = "execute_home_assistant_command",
  actions: HAActionReview[] = [{ key: command, description: command, needsConfirmation: false }]
) {
  const executed: string[] = [];
  let deleted = false;
  let config!: AgentLoopConfig;
  const execute = async (value: string, { authorize }: { authorize?: HAAuthorizer }) => {
    const refusal = await authorize?.(actions);
    if (refusal) return { success: false, message: refusal };
    executed.push(value);
    return { success: true, message: "Done." };
  };
  const stubs: Record<string, unknown> = {
    "../src/config": { AI_MODEL_ADVANCED: "test-model", AI_MODEL_ADVANCED_REASONING_EFFORT: "high" },
    "../src/memory": { getPromptMemoryContext: async () => "", AGENT_MEMORY_SYSTEM_INSTRUCTIONS: "" },
    "../src/agents/core/memoryTools": { buildMemoryToolDefinitions: () => [] },
    "../src/assistantCapabilities": {
      executeHomeAssistantCapability: execute,
      executeSceneRoutineCapability: execute,
    },
    "../src/agents/core/agentLoop": {
      createAgentLoop: (value: AgentLoopConfig) => {
        config = value;
        assert.equal(config.model, "test-model");
        assert.equal(config.reasoningEffort, "high");
        return {
          createSession: () => ({ id: "test-session" }),
          run: async () => {
            const tool = config.tools.find((item) => item.function.name === toolName)!;
            // A model-supplied confirmation flag cannot bypass asking the user.
            const result = await tool.execute!({ command, prompt: command, confirmed: true }) as { success: boolean; message: string };
            return { type: "complete", ...result };
          },
          deleteSession: () => { deleted = true; },
        };
      },
    },
  };
  const modulePath = requireModule.resolve("../src/textAssistant");
  const previous = new Map<string, NodeModule | undefined>([[modulePath, requireModule.cache[modulePath]]]);
  delete requireModule.cache[modulePath];
  try {
    for (const [name, exports] of Object.entries(stubs)) {
      const path = requireModule.resolve(name);
      previous.set(path, requireModule.cache[path]);
      requireModule.cache[path] = { id: path, filename: path, loaded: true, exports } as NodeModule;
    }
    const { runTextAssistant } = requireModule("../src/textAssistant") as typeof import("../src/textAssistant");
    return { runTextAssistant, executed, deleted: () => deleted };
  } finally {
    for (const [path, value] of previous) {
      if (value) requireModule.cache[path] = value;
      else delete requireModule.cache[path];
    }
  }
}

function options(command: string, requestInput: TextAssistantRunOptions["requestInput"]): TextAssistantRunOptions {
  return { command, requestInput, history: [], abortSignal: new AbortController().signal };
}

test("protected actions wait for a user's unambiguous confirmation", async () => {
  const fixture = assistantFixture("open the garage");
  const answers = ["maybe", "yes"];
  const prompts: string[] = [];
  const result = await fixture.runTextAssistant(options("open the garage", async (prompt, reason) => {
    assert.deepEqual(fixture.executed, []);
    assert.equal(reason, "action_confirmation");
    prompts.push(prompt);
    return answers.shift()!;
  }));
  assert.equal(prompts.length, 2);
  assert.equal(result.success, true);
  assert.deepEqual(fixture.executed, ["open the garage"]);
  assert.equal(fixture.deleted(), true);
});

test("declined or repeatedly unclear answers never execute the action", async () => {
  for (const answer of ["no", "maybe"]) {
    const fixture = assistantFixture("turn off all lights");
    let questions = 0;
    const result = await fixture.runTextAssistant(options("turn off all lights", async () => {
      questions += 1;
      return answer;
    }));
    assert.equal(questions, answer === "no" ? 1 : 3);
    assert.equal(result.success, false);
    assert.deepEqual(fixture.executed, []);
    assert.equal(fixture.deleted(), true);
  }
});

test("routine actions run without a confirmation question", async () => {
  const fixture = assistantFixture("turn on the bathroom light");
  await fixture.runTextAssistant(options("turn on the bathroom light", async () => {
    assert.fail("Routine commands must not ask for confirmation.");
  }));
  assert.deepEqual(fixture.executed, ["turn on the bathroom light"]);
});

test("an expired confirmation cleans up without executing the action", async () => {
  const fixture = assistantFixture("open the garage");
  await assert.rejects(fixture.runTextAssistant(options("open the garage", async () => {
    throw new Error("The Shortcut voice turn has ended.");
  })), /voice turn has ended/);
  assert.deepEqual(fixture.executed, []);
  assert.equal(fixture.deleted(), true);
});

for (const tool of ["execute_home_assistant_command", "run_scene_routine_agent"]) {
  test(`${tool} asks before an action that "good night" does not reveal`, async () => {
    const script = { key: "script", description: 'run the script "Good Night"', needsConfirmation: true };
    for (const answer of ["yes", "no"]) {
      const fixture = assistantFixture("good night", tool, [script]);
      const prompts: string[] = [];
      const result = await fixture.runTextAssistant(options("good night", async (prompt) => {
        assert.deepEqual(fixture.executed, []);
        prompts.push(prompt);
        return answer;
      }));
      assert.deepEqual(prompts, ['Please confirm: should I run the script "Good Night"?']);
      assert.equal(result.success, answer === "yes");
      assert.deepEqual(fixture.executed, answer === "yes" ? ["good night"] : []);
    }
    const routine = assistantFixture("movie time", tool, [{ ...script, needsConfirmation: false }]);
    await routine.runTextAssistant(options("movie time", async () => assert.fail("must not ask")));
    assert.deepEqual(routine.executed, ["movie time"]);
  });
}


test("wording-based confirmation discloses every resolved action", async () => {
  const command = "turn off all lights";
  const fixture = assistantFixture(command, undefined, [
    { key: "lights", description: 'turn off "Den Lights"', needsConfirmation: false },
    { key: "script", description: 'run the script "Bedtime"', needsConfirmation: true },
  ]);
  const prompts: string[] = [];
  const result = await fixture.runTextAssistant(options(command, async (prompt) => {
    assert.deepEqual(fixture.executed, []);
    prompts.push(prompt);
    return "no";
  }));
  assert.deepEqual(prompts, ['Please confirm: should I turn off "Den Lights" and run the script "Bedtime"?']);
  assert.equal(result.success, false);
  assert.deepEqual(fixture.executed, []);
});
