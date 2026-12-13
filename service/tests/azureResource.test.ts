import assert from "node:assert/strict";
import test from "node:test";
import { configureTestProviders } from "./helpers/agentFixtures";
import { parseModelSettings } from "../src/modelSettings";

configureTestProviders();
for (const suffix of ["EUS", "EUS2"]) {
  delete process.env["AZURE_OPENAI_RESOURCE_NAME_" + suffix];
  delete process.env["AZURE_OPENAI_API_KEY_" + suffix];
}
process.env.AZURE_OPENAI_RESOURCE_NAME = "test-resource";
process.env.AZURE_OPENAI_API_KEY = "test-key";
process.env.AI_MODEL_NANO = "shared";
process.env.AI_MODEL_MINI = '{"model":"shared","resourceName":"mini-east","reasoningEffort":"low"}';
process.env.AI_MODEL_ADVANCED = "";
process.env.AI_MODEL_HOME_ASSISTANT = "shared";
process.env.AI_MODEL_LIVE = '{"model":"voice","resourceName":"voice-east","apiKey":"inline-secret"}';
process.env.AI_MODEL_REALTIME = '{"model":"rt","resourceName":"native-east"}';
process.env.EMBEDDING_MODEL = '{"model":"vectors","resourceName":"vector-east"}';
process.env.AZURE_OPENAI_API_KEY_MINI_EAST = "  mini-secret  ";

test("inherited tiers keep routing while explicit names use the default", async () => {
  const config = await import("../src/config");
  const { azureResource } = await import("../src/azureResource");
  assert.equal(config.AI_MODEL_LIVE, "voice");
  assert.equal(config.AI_MODEL_LIVE_RESOURCE_NAME, "voice-east");
  assert.equal(config.AI_MODEL_ADVANCED_RESOURCE_NAME, "mini-east");
  assert.equal(parseModelSettings(config.DEFAULT_EVAL_MODEL)?.resourceName, "mini-east");
  assert.equal(azureResource(config.AI_MODEL_HOME_ASSISTANT_RESOURCE_NAME).resourceName, "test-resource");
  assert.equal(azureResource("voice-east").apiKey, "test-key");
  const { redactLogText } = await import("../src/logSanitizer");
  assert.equal(azureResource("mini-east", config.AI_MODEL_LIVE_API_KEY).apiKey, "inline-secret");
  assert.equal(redactLogText("inline-secret"), "[REDACTED]");
  assert.throws(() => parseModelSettings(process.env.AI_MODEL_LIVE, "AI_MODEL_MINI"), /AI_MODEL_MINI/);
  for (const apiKey of [" ", 42, null, "inline-secret\r\ninvalid"]) {
    assert.throws(() => parseModelSettings(JSON.stringify({ model: "voice", apiKey }), "AI_MODEL_LIVE"),
      (error: Error) => error.message.includes("AI_MODEL_LIVE") && !error.message.includes("inline-secret"));
  }
  assert.equal(redactLogText("  mini-secret  "), "[REDACTED]");
  assert.equal(redactLogText("mini-secret"), "[REDACTED]");
  for (const resourceName of ["", "https://wrong", "invalid.net", "user@host", "a/b", "x?y"]) {
    assert.throws(() => parseModelSettings(JSON.stringify({ model: "shared", resourceName })));
  }
});

test("same deployment on different resources uses separate SDK hosts and credentials", async t => {
  const config = await import("../src/config");
  const { generateCompletion, generateVisionText } = await import("../src/ai");
  const { generateEmbedding } = await import("../src/agents/tv/teaching/embeddings");
  const requests: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { model } = JSON.parse(String(init.body));
    requests.push([new URL(url).hostname, new Headers(init.headers).get("api-key"), model]);
    if (model === "vectors") return Response.json({ data: [{ embedding: [1, 2], index: 0 }], usage: { prompt_tokens: 1 } });
    return Response.json({ id: "synthetic", model, created_at: 1, output: [], usage: { input_tokens: 1, output_tokens: 0 } });
  });
  await generateCompletion({ model: "shared", messages: [{ role: "user", content: "test" }] });
  await generateVisionText({ model: config.AI_MODEL_MINI!, resourceName: config.AI_MODEL_MINI_RESOURCE_NAME,
    prompt: "test", imageBase64: "AA==", imageContentType: "image/png" });
  assert.deepEqual(await generateEmbedding("test"), [1, 2]);
  assert.deepEqual(requests, [
    ["test-resource.openai.azure.com", "test-key", "shared"],
    ["mini-east.openai.azure.com", "mini-secret", "shared"],
    ["vector-east.openai.azure.com", "test-key", "vectors"],
  ]);
});

test("eval workers allow only their configured model hosts", async () => {
  const { evalModelHosts } = await import("../src/evals/modelHosts");
  const { networkAllowed } = await import("../src/evals/network");
  const judge = '{"model":"judge","resourceName":"judge-east"}';
  const config = await import("../src/config");
  const hosts = evalModelHosts([judge, config.DEFAULT_EVAL_MODEL]);
  assert.deepEqual(evalModelHosts([judge, "baseline", "candidate"]), [
    "judge-east.openai.azure.com", "test-resource.openai.azure.com",
  ]);
  const allowed = (name: string) => networkAllowed(new URL(`https://${name}.openai.azure.com/openai/v1/responses`), "POST", {}, hosts);
  assert.ok(allowed("judge-east") && allowed("mini-east"));
  assert.ok(!allowed("test-resource") && !allowed("voice-east"));
});
