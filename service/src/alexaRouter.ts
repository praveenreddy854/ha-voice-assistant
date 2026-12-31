import express, { type ErrorRequestHandler } from "express";
import { setTimeout as delay } from "timers/promises";
import { z } from "zod";
import {
  createAlexaSignatureVerifier,
  type AlexaSignatureVerifier,
} from "./alexaRequestVerifier";
import { redactLogText, safeErrorDetails } from "./logSanitizer";
import type {
  TextAssistantSessionService,
  TextAssistantSessionSnapshot,
} from "./textAssistantSessions";

export interface AlexaRouterOptions {
  skillId: string;
  sessions: TextAssistantSessionService;
  verifySignature?: AlexaSignatureVerifier;
  commandsPerMinute?: number;
  responseBudgetMs?: number;
  now?: () => number;
}

const ALEXA_HISTORY_SCOPE = "alexa";
const TIMESTAMP_TOLERANCE_MS = 150_000;
// A timestamp may be up to one tolerance ahead, then stay valid for another.
const REQUEST_ID_RETENTION_MS = 2 * TIMESTAMP_TOLERANCE_MS;
// Alexa allows about eight seconds in total, including network time.
const RESPONSE_BUDGET_MS = 6000;
const POLL_INTERVAL_MS = 100;
const MAX_SPEECH_CHARACTERS = 8000;

const COMMAND_PROMPT = "What would you like me to do?";
const HELP =
  "You can ask me to control your home, answer a question, or set a reminder. For example, say: turn on the bathroom light. What would you like me to do?";
const NOT_UNDERSTOOD = "Sorry, I didn't catch that.";
const STILL_WORKING =
  "I'm still working on that, so I can't confirm the result yet. Should I check again?";

const applicationSchema = z.object({ applicationId: z.string() });
const envelopeSchema = z.object({
  version: z.string(),
  session: z
    .object({ sessionId: z.string().min(1), application: applicationSchema })
    .optional(),
  context: z.object({ System: z.object({ application: applicationSchema }) }),
  request: z.object({
    type: z.string().min(1),
    requestId: z.string().min(1),
    timestamp: z.string(),
    intent: z
      .object({
        name: z.string().min(1),
        slots: z
          .record(z.string(), z.object({ value: z.string().optional() }))
          .optional(),
      })
      .optional(),
  }),
});
type AlexaEnvelope = z.infer<typeof envelopeSchema>;

interface AlexaConversation {
  conversationId: string;
  inputPresented: boolean;
}

function say(text: string) {
  return {
    version: "1.0",
    response: {
      outputSpeech: {
        type: "PlainText",
        text: text.slice(0, MAX_SPEECH_CHARACTERS),
      },
      shouldEndSession: true,
    },
  };
}

function ask(text: string, reprompt = text) {
  const { version, response } = say(text);
  return {
    version,
    response: {
      ...response,
      reprompt: { outputSpeech: say(reprompt).response.outputSpeech },
      shouldEndSession: false,
    },
  };
}

function silent() {
  return { version: "1.0", response: {} };
}

export function createAlexaRouter(options: AlexaRouterOptions): express.Router {
  const router = express.Router();
  const { sessions, skillId } = options;
  const verifySignature =
    options.verifySignature ?? createAlexaSignatureVerifier();
  const now = options.now ?? Date.now;
  const commandsPerMinute = options.commandsPerMinute ?? 30;
  const responseBudgetMs = options.responseBudgetMs ?? RESPONSE_BUDGET_MS;
  const seenRequestIds = new Map<string, number>();
  // Alexa session ID to the Text Assistant session it is waiting on.
  const conversations = new Map<string, AlexaConversation>();
  let rateWindow = { startedAt: 0, count: 0 };

  function parseEnvelope(body: unknown): AlexaEnvelope {
    if (!Buffer.isBuffer(body)) throw new Error("The request body is missing.");
    let json: unknown;
    try {
      json = JSON.parse(body.toString("utf8"));
    } catch {
      throw new Error("The request body is not valid JSON.");
    }
    const parsed = envelopeSchema.safeParse(json);
    if (!parsed.success) throw new Error("The request envelope is malformed.");
    const { session, context, request } = parsed.data;
    if (
      context.System.application.applicationId !== skillId ||
      (session && session.application.applicationId !== skillId)
    ) {
      throw new Error("The request is for a different skill.");
    }
    if (
      !(Math.abs(now() - Date.parse(request.timestamp)) <= TIMESTAMP_TOLERANCE_MS)
    ) {
      throw new Error("The request timestamp is outside the allowed window.");
    }
    if (
      (request.type === "LaunchRequest" || request.type === "IntentRequest") &&
      !session
    ) {
      throw new Error("The request has no session.");
    }
    if (request.type === "IntentRequest" && !request.intent) {
      throw new Error("The request has no intent.");
    }
    return parsed.data;
  }

  /** Called only after signature verification, so forged IDs cannot block real ones. */
  function rejectReplay(requestId: string): void {
    const current = now();
    for (const [id, seenAt] of seenRequestIds) {
      if (current - seenAt > REQUEST_ID_RETENTION_MS) seenRequestIds.delete(id);
    }
    if (seenRequestIds.has(requestId)) {
      throw new Error("The request ID was already used.");
    }
    seenRequestIds.set(requestId, current);
  }

  function rateLimited(): boolean {
    const current = now();
    if (current - rateWindow.startedAt >= 60_000) {
      rateWindow = { startedAt: current, count: 0 };
    }
    rateWindow.count += 1;
    return rateWindow.count > commandsPerMinute;
  }

  function currentSnapshot(
    alexaSessionId: string
  ): TextAssistantSessionSnapshot | undefined {
    const conversation = conversations.get(alexaSessionId);
    return conversation
      ? sessions.get(ALEXA_HISTORY_SCOPE, conversation.conversationId)
      : undefined;
  }

  /** Speaks the outcome, the pending question, or that the outcome is unknown. */
  async function report(alexaSessionId: string, deadline: number, note = "") {
    let snapshot = currentSnapshot(alexaSessionId);
    while (snapshot?.status === "running" && performance.now() < deadline) {
      await delay(POLL_INTERVAL_MS);
      snapshot = currentSnapshot(alexaSessionId);
    }
    if (!snapshot) {
      conversations.delete(alexaSessionId);
      return say("I lost track of that request, so I can't confirm the result.");
    }
    if (snapshot.status === "running") {
      return ask(`${note}${STILL_WORKING}`, STILL_WORKING);
    }
    const message = redactLogText(snapshot.message);
    if (snapshot.status === "input_required") {
      const conversation = conversations.get(alexaSessionId);
      if (conversation) conversation.inputPresented = true;
      return ask(`${note}${message}`, message);
    }
    conversations.delete(alexaSessionId);
    return say(`${note}${message}`);
  }

  function startCommand(
    alexaSessionId: string,
    command: string,
    deadline: number
  ) {
    for (const id of conversations.keys()) {
      if (!currentSnapshot(id)) conversations.delete(id);
    }
    const { conversationId } = sessions.start(ALEXA_HISTORY_SCOPE, command);
    conversations.set(alexaSessionId, { conversationId, inputPresented: false });
    return report(alexaSessionId, deadline);
  }

  function answer(
    alexaSessionId: string,
    conversation: AlexaConversation,
    text: string,
    deadline: number
  ) {
    conversation.inputPresented = false;
    sessions.submitInput(ALEXA_HISTORY_SCOPE, conversation.conversationId, text);
    return report(alexaSessionId, deadline);
  }

  function stop(alexaSessionId: string) {
    const snapshot = currentSnapshot(alexaSessionId);
    conversations.delete(alexaSessionId);
    if (snapshot?.status === "running") {
      sessions.cancel(ALEXA_HISTORY_SCOPE, snapshot.conversationId);
      return say("I stopped that request, but part of it may already have run.");
    }
    if (snapshot?.status === "input_required") {
      sessions.cancel(ALEXA_HISTORY_SCOPE, snapshot.conversationId);
      return say("Okay, I cancelled the rest of that request.");
    }
    return snapshot ? say(redactLogText(snapshot.message)) : say("Goodbye.");
  }

  async function handleIntent(
    alexaSessionId: string,
    intent: NonNullable<AlexaEnvelope["request"]["intent"]>,
    deadline: number
  ) {
    const conversation = conversations.get(alexaSessionId);
    const snapshot = currentSnapshot(alexaSessionId);
    const pending = snapshot?.status === "input_required" ? snapshot : undefined;
    // Only submit a reply after this session has spoken the pending question.
    const awaitingAnswer =
      pending && conversation?.inputPresented ? conversation : undefined;
    const unreported = conversation && !awaitingAnswer;
    const reask = (text: string) => {
      if (pending && conversation) conversation.inputPresented = true;
      const question = pending
        ? redactLogText(pending.message)
        : unreported
          ? "Should I check on your last request?"
          : COMMAND_PROMPT;
      return ask(`${text} ${question}`, question);
    };

    switch (intent.name) {
      case "AssistantCommandIntent": {
        const command = intent.slots?.command?.value?.trim();
        if (!command || command.length > (awaitingAnswer ? 1000 : 2000)) {
          return reask(NOT_UNDERSTOOD);
        }
        if (unreported) {
          return report(
            alexaSessionId,
            deadline,
            "I didn't start your new request, because I was still on the last one. For the last one: "
          );
        }
        if (rateLimited()) {
          return reask("That's too many requests right now, so I didn't run it. Try again in a minute.");
        }
        return awaitingAnswer
          ? answer(alexaSessionId, awaitingAnswer, command, deadline)
          : startCommand(alexaSessionId, command, deadline);
      }
      case "AMAZON.YesIntent":
        if (awaitingAnswer) {
          return answer(alexaSessionId, awaitingAnswer, "yes", deadline);
        }
        return unreported
          ? report(alexaSessionId, deadline)
          : ask(COMMAND_PROMPT);
      case "AMAZON.NoIntent":
        if (awaitingAnswer) {
          return answer(alexaSessionId, awaitingAnswer, "no", deadline);
        }
        if (snapshot?.status === "running") {
          conversations.delete(alexaSessionId);
          return say("Okay. It's still running, and I haven't confirmed the result.");
        }
        return stop(alexaSessionId);
      case "AMAZON.HelpIntent":
        return pending || unreported
          ? reask("You can answer, or say cancel to stop.")
          : ask(HELP, COMMAND_PROMPT);
      case "AMAZON.CancelIntent":
      case "AMAZON.StopIntent":
      case "AMAZON.NavigateHomeIntent":
        return stop(alexaSessionId);
      case "AMAZON.FallbackIntent":
        return reask(NOT_UNDERSTOOD);
      default:
        return reask("Sorry, I can't do that.");
    }
  }

  async function handleRequest(envelope: AlexaEnvelope, deadline: number) {
    const { request, session } = envelope;
    if (request.type === "LaunchRequest") return ask(COMMAND_PROMPT);
    if (request.type === "IntentRequest") {
      return handleIntent(session!.sessionId, request.intent!, deadline);
    }
    if (request.type === "SessionEndedRequest" && session) {
      // Nobody can answer a pending question now. Running work may finish.
      const snapshot = currentSnapshot(session.sessionId);
      if (snapshot?.status === "input_required") {
        sessions.cancel(ALEXA_HISTORY_SCOPE, snapshot.conversationId);
      }
      conversations.delete(session.sessionId);
    }
    return silent();
  }

  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    // Signature verification can download a certificate, so start timing here.
    res.locals.deadline = performance.now() + responseBudgetMs;
    next();
  });

  // The signature covers the exact bytes, so keep the body unparsed.
  router.post(
    "/",
    express.raw({ type: () => true, limit: "128kb" }),
    async (req, res) => {
      let envelope: AlexaEnvelope;
      try {
        envelope = parseEnvelope(req.body);
        await verifySignature(
          req.body,
          req.get("SignatureCertChainUrl"),
          req.get("Signature-256")
        );
        rejectReplay(envelope.request.requestId);
      } catch (error) {
        console.warn("[Alexa] Request rejected:", safeErrorDetails(error).message);
        res.status(400).json({ error: "Invalid Alexa request." });
        return;
      }
      try {
        res.json(await handleRequest(envelope, res.locals.deadline));
      } catch (error) {
        console.error("[Alexa] Request failed:", safeErrorDetails(error).message);
        res.json(say("Something went wrong, so I can't confirm that request."));
      }
    }
  );

  const bodyErrorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    const tooLarge = (error as { status?: number }).status === 413;
    res
      .status(tooLarge ? 413 : 400)
      .json({ error: tooLarge ? "Alexa payload is too large." : "Invalid Alexa request." });
  };
  router.use(bodyErrorHandler);

  return router;
}
