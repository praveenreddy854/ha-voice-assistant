import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPrivateKey, randomUUID, sign, X509Certificate, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import { createAlexaRouter } from "../src/alexaRouter";
import {
  createAlexaSignatureVerifier,
  normalizeCertChainUrl,
} from "../src/alexaRequestVerifier";
import { classifyConfirmationAnswer } from "../src/assistantPolicy";
import type { TextAssistantRunOptions, TextAssistantRunResult } from "../src/textAssistant";
import { configureTestProviders, deferred } from "./helpers/agentFixtures";

configureTestProviders();
const { TextAssistantSessionManager } = require("../src/textAssistantSessions") as typeof import("../src/textAssistantSessions");

const SKILL_ID = "amzn1.ask.skill.test";
const CERT_URL = "https://s3.amazonaws.com/echo.api/echo-api-cert.pem";
const DAY_MS = 24 * 60 * 60 * 1000;

// A throwaway CA, so signature checks run for real without a committed key.
const pkiDir = mkdtempSync(path.join(tmpdir(), "alexa-pki-"));
after(() => rmSync(pkiDir, { recursive: true, force: true }));

interface Issued {
  pem: string;
  key: KeyObject;
}

function issue(
  name: string,
  extensions: string,
  issuer?: string,
  reuseKeyOf?: string,
  days = 30
): Issued {
  const file = (suffix: string) => path.join(pkiDir, suffix);
  const keyFile = file(`${reuseKeyOf ?? name}.key`);
  const run = (...args: string[]) => execFileSync("openssl", args, { stdio: "pipe" });
  if (!reuseKeyOf) run("genrsa", "-out", keyFile, "2048");
  writeFileSync(file("ext.cnf"), extensions);
  run("req", "-new", "-key", keyFile, "-subj", `/CN=${reuseKeyOf ?? name}`, "-out", file("req.csr"));
  run(
    "x509", "-req", "-sha256", "-days", String(days), "-in", file("req.csr"),
    "-extfile", file("ext.cnf"), "-out", file(`${name}.crt`),
    ...(issuer
      ? ["-CA", file(`${issuer}.crt`), "-CAkey", file(`${issuer}.key`), "-set_serial", String(Date.now())]
      : ["-signkey", keyFile])
  );
  return {
    pem: readFileSync(file(`${name}.crt`), "utf8"),
    key: createPrivateKey(readFileSync(keyFile)),
  };
}

const CA = "basicConstraints=critical,CA:TRUE\n";
const ALEXA_LEAF = "basicConstraints=CA:FALSE\nsubjectAltName=DNS:echo-api.amazon.com\n";
const root = issue("root", CA);
const intermediate = issue("intermediate", CA, "root");
const leaf = issue("leaf", ALEXA_LEAF, "intermediate");
issue("legacy", CA);
const crossSignedRoot = issue("cross-root", CA, "legacy", "root");
const wrongHostLeaf = issue("wrong-host", "subjectAltName=DNS:example.com\n", "intermediate");
const subjectOnlyLeaf = issue("echo-api.amazon.com", "basicConstraints=CA:FALSE\n", "intermediate");
const notACa = issue("not-a-ca", ALEXA_LEAF, "intermediate");
const leafFromNonCa = issue("bad-issuer", ALEXA_LEAF, "not-a-ca");
const rogueLeaf = issue("rogue", ALEXA_LEAF, "legacy");

const goodChain = leaf.pem + intermediate.pem + crossSignedRoot.pem;

function verifierFor(chain = goodChain, now?: () => number) {
  return createAlexaSignatureVerifier({
    downloadChain: async () => chain,
    trustedRoots: [root.pem],
    now,
  });
}

function signBody(body: string, key = leaf.key): string {
  return sign("sha256", Buffer.from(body), key).toString("base64");
}

interface AlexaResponse {
  version: string;
  response: {
    outputSpeech?: { type: string; text: string };
    reprompt?: { outputSpeech: { type: string; text: string } };
    shouldEndSession?: boolean;
  };
}

interface EnvelopeOptions {
  intent?: string;
  command?: string;
  type?: string;
  sessionId?: string;
  requestId?: string;
  timestamp?: number;
  skillId?: string;
  sessionSkillId?: string;
}

function envelope(options: EnvelopeOptions = {}) {
  const skillId = options.skillId ?? SKILL_ID;
  const type = options.type ?? "IntentRequest";
  return {
    version: "1.0",
    session: {
      new: true,
      sessionId: options.sessionId ?? "session-1",
      application: { applicationId: options.sessionSkillId ?? skillId },
    },
    context: { System: { application: { applicationId: skillId } } },
    request: {
      type,
      requestId: options.requestId ?? randomUUID(),
      timestamp: new Date(options.timestamp ?? Date.now()).toISOString(),
      locale: "en-US",
      ...(type === "IntentRequest" && {
        intent: {
          name: options.intent ?? "AssistantCommandIntent",
          slots: options.command
            ? { command: { name: "command", value: options.command } }
            : {},
        },
      }),
    },
  };
}

interface Harness {
  commands: string[];
  post(body: string, headers?: Record<string, string>): Promise<Response>;
  send(options?: EnvelopeOptions): Promise<AlexaResponse>;
}

async function withSkill(
  execute: (options: TextAssistantRunOptions) => Promise<TextAssistantRunResult>,
  run: (harness: Harness) => Promise<void>,
  routerOptions: { responseBudgetMs?: number; commandsPerMinute?: number } = {}
): Promise<void> {
  const commands: string[] = [];
  const sessions = new TextAssistantSessionManager({
    executor: (options) => {
      commands.push(options.command);
      return execute(options);
    },
    sessionTtlMs: 5_000,
  });
  const app = express();
  app.use(
    "/api/integrations/alexa",
    createAlexaRouter({
      skillId: SKILL_ID,
      sessions,
      verifySignature: verifierFor(),
      ...routerOptions,
    })
  );
  // Same order as index.ts: the global parser must not consume the raw body.
  app.use(express.json());
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/integrations/alexa`;

  const post: Harness["post"] = (body, headers) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(headers ?? {
          SignatureCertChainUrl: CERT_URL,
          "Signature-256": signBody(body),
        }),
      },
      body,
    });
  const send: Harness["send"] = async (options) => {
    const response = await post(JSON.stringify(envelope(options)));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = (await response.json()) as AlexaResponse;
    assert.equal(body.version, "1.0");
    return body;
  };
  try {
    await run({ commands, post, send });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const done = async () => ({ success: true, message: "Done." });
const speech = (body: AlexaResponse) => body.response.outputSpeech?.text ?? "";

test("runs a signed command once and speaks success or failure", async () => {
  await withSkill(
    async ({ command }) =>
      command.includes("bathroom")
        ? { success: true, message: "Done." }
        : { success: false, message: "The kitchen light is unavailable." },
    async ({ commands, send }) => {
      const success = await send({ command: "turn on the bathroom light" });
      assert.deepEqual(success.response, {
        outputSpeech: { type: "PlainText", text: "Done." },
        shouldEndSession: true,
      });
      const failure = await send({ command: "turn on the kitchen light" });
      assert.equal(speech(failure), "The kitchen light is unavailable.");
      assert.equal(failure.response.shouldEndSession, true);
      assert.deepEqual(commands, [
        "turn on the bathroom light",
        "turn on the kitchen light",
      ]);
    }
  );
});

test("verifies the exact request bytes, not re-serialized JSON", async () => {
  await withSkill(done, async ({ commands, post }) => {
    const body = JSON.stringify(envelope({ command: "allumer café" }), null, 3) + "\n";
    assert.equal((await post(body)).status, 200);
    assert.deepEqual(commands, ["allumer café"]);
  });
});

test("rejects unsigned, tampered, and untrusted requests before execution", async () => {
  await withSkill(done, async ({ commands, post }) => {
    const body = JSON.stringify(envelope({ command: "unlock the front door" }));
    const signature = signBody(body);
    const rejected: Array<[string, string, Record<string, string>]> = [
      ["unsigned", body, {}],
      ["no signature", body, { SignatureCertChainUrl: CERT_URL }],
      ["no certificate URL", body, { "Signature-256": signature }],
      ["tampered body", body.replace("front", "back"), { SignatureCertChainUrl: CERT_URL, "Signature-256": signature }],
      ["other key", body, { SignatureCertChainUrl: CERT_URL, "Signature-256": signBody(body, rogueLeaf.key) }],
      ["garbage signature", body, { SignatureCertChainUrl: CERT_URL, "Signature-256": "AAAA" }],
      ["foreign certificate URL", body, { SignatureCertChainUrl: "https://example.com/echo.api/cert.pem", "Signature-256": signature }],
    ];
    for (const [name, payload, headers] of rejected) {
      const response = await post(payload, headers);
      assert.equal(response.status, 400, name);
      assert.deepEqual(await response.json(), { error: "Invalid Alexa request." });
    }
    assert.deepEqual(commands, []);
    // Forged attempts must not burn the genuine request's ID.
    assert.equal((await post(body)).status, 200);
    assert.equal(commands.length, 1);
  });
});

test("rejects stale, future, wrong-skill, and malformed signed requests", async () => {
  await withSkill(done, async ({ commands, post }) => {
    const command = "turn on the bathroom light";
    const { session: _session, ...noSession } = envelope({ command });
    const noIntent = envelope({ command });
    delete noIntent.request.intent;
    const badTimestamp = envelope({ command });
    badTimestamp.request.timestamp = "yesterday";
    const rejected: Array<[string, string]> = [
      ["stale", JSON.stringify(envelope({ command, timestamp: Date.now() - 151_000 }))],
      ["future", JSON.stringify(envelope({ command, timestamp: Date.now() + 160_000 }))],
      ["bad timestamp", JSON.stringify(badTimestamp)],
      ["wrong skill", JSON.stringify(envelope({ command, skillId: "amzn1.ask.skill.other" }))],
      ["mismatched session skill", JSON.stringify(envelope({ command, sessionSkillId: "amzn1.ask.skill.other" }))],
      ["invalid JSON", "{"],
      ["empty", ""],
      ["not an envelope", "[]"],
      ["no session", JSON.stringify(noSession)],
      ["no intent", JSON.stringify(noIntent)],
    ];
    for (const [name, body] of rejected) {
      assert.equal((await post(body)).status, 400, name);
    }
    const oversized = JSON.stringify(envelope({ command: "x".repeat(140_000) }));
    assert.equal((await post(oversized)).status, 413);
    assert.deepEqual(commands, []);
  });
});

test("rejects a replayed request ID without running the command again", async () => {
  await withSkill(done, async ({ commands, post }) => {
    const body = JSON.stringify(envelope({ command: "turn on the bathroom light" }));
    const responses = await Promise.all([post(body), post(body)]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 400]);
    assert.equal((await post(body)).status, 400);
    assert.equal(commands.length, 1);
  });
});

test("answers launch, help, cancel, stop, fallback, unsupported, and session end", async () => {
  await withSkill(done, async ({ commands, send }) => {
    for (const options of [
      { type: "LaunchRequest" },
      { intent: "AMAZON.HelpIntent" },
      { intent: "AMAZON.FallbackIntent" },
      { intent: "SomethingElseIntent" },
      { intent: "AssistantCommandIntent" },
    ]) {
      const { response } = await send(options);
      assert.equal(response.shouldEndSession, false);
      assert.ok(response.outputSpeech?.text);
      assert.ok(response.reprompt?.outputSpeech.text);
    }
    for (const intent of ["AMAZON.CancelIntent", "AMAZON.StopIntent"]) {
      const { response } = await send({ intent });
      assert.equal(response.shouldEndSession, true);
      assert.equal(response.outputSpeech?.text, "Goodbye.");
    }
    assert.deepEqual((await send({ type: "SessionEndedRequest" })).response, {});
    assert.deepEqual(commands, []);
  });
});

test("continues clarification and protected-action confirmation in the Alexa session", async () => {
  let unlocked = 0;
  await withSkill(
    async ({ requestInput }) => {
      const door = await requestInput("Which door?", "clarification");
      const decision = classifyConfirmationAnswer(
        await requestInput(`Should I unlock the ${door}?`, "action_confirmation")
      );
      if (decision !== "confirmed") return { success: false, message: "Cancelled." };
      unlocked += 1;
      return { success: true, message: "Done." };
    },
    async ({ commands, send }) => {
      const question = await send({ command: "unlock the door" });
      assert.equal(speech(question), "Which door?");
      assert.equal(question.response.shouldEndSession, false);

      const confirm = await send({ command: "front door" });
      assert.equal(speech(confirm), "Should I unlock the front door?");
      assert.equal(unlocked, 0);

      // Another Alexa session cannot confirm this action.
      await send({ intent: "AMAZON.YesIntent", sessionId: "session-2" });
      assert.equal(unlocked, 0);
      assert.match(speech(await send({ intent: "AMAZON.FallbackIntent" })), /Should I unlock/);

      assert.equal(speech(await send({ intent: "AMAZON.YesIntent" })), "Done.");
      assert.equal(unlocked, 1);
      assert.deepEqual(commands, ["unlock the door"]);

      await send({ command: "unlock the door" });
      await send({ command: "back door" });
      assert.equal(speech(await send({ intent: "AMAZON.NoIntent" })), "Cancelled.");
      assert.equal(unlocked, 1);
    }
  );
});

test("cancelling or leaving a pending confirmation never runs the action", async () => {
  let aborted = 0;
  let unlocked = 0;
  await withSkill(
    async ({ requestInput, abortSignal }) => {
      abortSignal.addEventListener("abort", () => { aborted += 1; });
      await requestInput("Should I unlock the front door?", "action_confirmation");
      unlocked += 1;
      return { success: true, message: "Done." };
    },
    async ({ send }) => {
      await send({ command: "unlock the front door" });
      const cancelled = await send({ intent: "AMAZON.CancelIntent" });
      assert.match(speech(cancelled), /cancelled/);
      assert.equal(aborted, 1);

      await send({ command: "unlock the front door" });
      await send({ type: "SessionEndedRequest" });
      assert.equal(aborted, 2);
      await send({ intent: "AMAZON.YesIntent" });
      assert.equal(unlocked, 0);
    }
  );
});

test("reports slow work as unfinished, then its real result, without rerunning it", async () => {
  const work = deferred();
  await withSkill(
    async () => {
      await work.promise;
      return { success: false, message: "The vacuum did not respond." };
    },
    async ({ commands, send }) => {
      const waiting = await send({ command: "start the vacuum" });
      assert.match(speech(waiting), /can't confirm the result yet/);
      assert.equal(waiting.response.shouldEndSession, false);

      const repeated = await send({ command: "start the vacuum" });
      assert.match(speech(repeated), /didn't start your new request/);

      work.resolve();
      const finished = await send({ intent: "AMAZON.YesIntent" });
      assert.equal(speech(finished), "The vacuum did not respond.");
      assert.equal(finished.response.shouldEndSession, true);
      assert.deepEqual(commands, ["start the vacuum"]);
    },
    { responseBudgetMs: 50 }
  );
});

test("a reply to the wait prompt cannot answer an unheard confirmation", async () => {
  const beginConfirmation = deferred();
  const pendingConfirmation = deferred();
  const answers: string[] = [];
  await withSkill(
    async ({ requestInput }) => {
      await beginConfirmation.promise;
      const pending = requestInput("Should I unlock the front door?", "action_confirmation");
      pendingConfirmation.resolve();
      answers.push(await pending);
      return { success: true, message: "Done." };
    },
    async ({ commands, send }) => {
      const waiting = await send({ command: "unlock the front door" });
      assert.match(speech(waiting), /Should I check again/);

      beginConfirmation.resolve();
      await pendingConfirmation.promise;
      const question = await send({ intent: "AMAZON.YesIntent" });
      assert.equal(speech(question), "Should I unlock the front door?");
      assert.deepEqual(answers, []);

      assert.equal(speech(await send({ intent: "AMAZON.YesIntent" })), "Done.");
      assert.deepEqual(answers, ["yes"]);
      assert.deepEqual(commands, ["unlock the front door"]);
    },
    { responseBudgetMs: 50 }
  );
});

test("stopping slow work aborts it without claiming nothing happened", async () => {
  let aborted = false;
  await withSkill(
    ({ abortSignal }) =>
      new Promise((_resolve, reject) => {
        abortSignal.addEventListener("abort", () => {
          aborted = true;
          reject(abortSignal.reason);
        });
      }),
    async ({ send }) => {
      await send({ command: "start the vacuum" });
      const stopped = await send({ intent: "AMAZON.StopIntent" });
      assert.match(speech(stopped), /may already have run/);
      assert.equal(stopped.response.shouldEndSession, true);
      assert.equal(aborted, true);
    },
    { responseBudgetMs: 50 }
  );
});

test("rate-limits commands with a spoken refusal", async () => {
  await withSkill(
    done,
    async ({ commands, send }) => {
      await send({ command: "first" });
      assert.match(speech(await send({ command: "second" })), /didn't run it/);
      assert.deepEqual(commands, ["first"]);
    },
    { commandsPerMinute: 1 }
  );
});

test("redacts credentials from spoken failures", async () => {
  await withSkill(
    async () => { throw new Error("Rejected Bearer test-token"); },
    async ({ send }) => {
      const failed = await send({ command: "turn on the light" });
      assert.match(speech(failed), /REDACTED/);
      assert.doesNotMatch(speech(failed), /test-token/);
    }
  );
});

test("validates the certificate chain, host name, and validity period", async () => {
  const body = Buffer.from("body");
  const check = (chain: string, key: KeyObject, now?: () => number) =>
    verifierFor(chain, now)(body, CERT_URL, signBody("body", key));

  // Accepts Amazon's shape: a cross-signed root whose own issuer is unknown.
  await check(goodChain, leaf.key);
  await assert.rejects(check(leaf.pem, leaf.key), /not trusted/);
  await assert.rejects(check(rogueLeaf.pem, rogueLeaf.key), /not trusted/);
  await assert.rejects(
    check(leafFromNonCa.pem + notACa.pem + intermediate.pem, leafFromNonCa.key),
    /not trusted/
  );
  await assert.rejects(check(wrongHostLeaf.pem + intermediate.pem, wrongHostLeaf.key), /not for the Alexa service/);
  await assert.rejects(
    check(subjectOnlyLeaf.pem + intermediate.pem, subjectOnlyLeaf.key),
    /not for the Alexa service/
  );
  await assert.rejects(check("", leaf.key), /not for the Alexa service/);
  await assert.rejects(check(goodChain, leaf.key, () => Date.now() + 31 * DAY_MS), /validity period/);
  await assert.rejects(check(goodChain, leaf.key, () => Date.now() - DAY_MS), /validity period/);
});

test("caches the chain but rechecks its expiry", async () => {
  let downloads = 0;
  let now = Date.now();
  const verify = createAlexaSignatureVerifier({
    downloadChain: async () => { downloads += 1; return goodChain; },
    trustedRoots: [root.pem],
    now: () => now,
  });
  const args = [Buffer.from("body"), CERT_URL, signBody("body")] as const;
  await verify(...args);
  await verify(...args);
  assert.equal(downloads, 1);
  now += 31 * DAY_MS;
  await assert.rejects(verify(...args), /validity period/);
  assert.equal(downloads, 2);
});

test("downloads a renewed certificate from the same URL when the cached one expires", async () => {
  const oldLeaf = issue("old-leaf", ALEXA_LEAF, "intermediate", undefined, 1);
  let now = Date.now();
  let servedLeaf = oldLeaf;
  let downloads = 0;
  const verify = createAlexaSignatureVerifier({
    downloadChain: async () => {
      downloads += 1;
      return servedLeaf.pem + intermediate.pem;
    },
    trustedRoots: [root.pem],
    now: () => now,
  });
  const body = Buffer.from("body");
  await verify(body, CERT_URL, signBody("body", oldLeaf.key));
  assert.equal(downloads, 1);

  now = Date.parse(new X509Certificate(oldLeaf.pem).validTo) + 1000;
  servedLeaf = leaf;
  await verify(body, CERT_URL, signBody("body", leaf.key));
  await verify(body, CERT_URL, signBody("body", leaf.key));
  assert.equal(downloads, 2);
});

test("accepts only Amazon's certificate URL form", () => {
  for (const url of [
    CERT_URL,
    "HTTPS://S3.amazonaws.com:443/echo.api/echo-api-cert.pem#part",
    "https://s3.amazonaws.com/echo.api/../echo.api//echo-api-cert.pem",
  ]) {
    assert.equal(normalizeCertChainUrl(url), CERT_URL);
  }
  for (const url of [
    "http://s3.amazonaws.com/echo.api/echo-api-cert.pem",
    "https://notamazon.com/echo.api/echo-api-cert.pem",
    "https://s3.amazonaws.com/EcHo.aPi/echo-api-cert.pem",
    "https://s3.amazonaws.com/invalid.path/echo-api-cert.pem",
    "https://s3.amazonaws.com:563/echo.api/echo-api-cert.pem",
    "https://s3.amazonaws.com/echo.api/../other/cert.pem",
    "https://s3.amazonaws.com/echo.api/%2e%2e/other/cert.pem",
    "https://s3.amazonaws.com@example.com/echo.api/cert.pem",
    "not a url",
  ]) {
    assert.throws(() => normalizeCertChainUrl(url), undefined, url);
  }
});
