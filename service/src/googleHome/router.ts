import express, { type ErrorRequestHandler, type Request, type Response } from "express";
import { z } from "zod";
import { safeErrorDetails } from "../logSanitizer";
import type { GoogleHomeConfig } from "./config";
import { errorResponse, GoogleHomeFulfillment } from "./fulfillment";
import { ACCESS_TOKEN_TTL_SECONDS, GoogleHomeGrants, sameSecret } from "./grants";

const authorizeSchema = z.object({
  client_id: z.string(),
  redirect_uri: z.string(),
  response_type: z.literal("code"),
  state: z.string(),
});
const clientSchema = z.object({ client_id: z.string(), client_secret: z.string() });
const tokenSchema = z.discriminatedUnion("grant_type", [
  z.object({
    grant_type: z.literal("authorization_code"),
    code: z.string(),
    redirect_uri: z.string(),
  }),
  z.object({ grant_type: z.literal("refresh_token"), refresh_token: z.string() }),
]);

/**
 * Limits are shared by all callers because every request arrives from the HTTPS
 * proxy's address. Valid and invalid credentials are counted separately so that
 * strangers cannot exhaust Google's allowance.
 */
function createLimiter(limit: number, windowMs: number, now: () => number) {
  let startedAt = -Infinity;
  let count = 0;
  const roll = () => {
    if (now() - startedAt >= windowMs) {
      startedAt = now();
      count = 0;
    }
  };
  return {
    exceeded: () => { roll(); return count >= limit; },
    hit: () => { roll(); count += 1; },
  };
}

// The form has no action, so it posts back to this URL with the OAuth query intact.
const loginPage = (message = "") => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Link Home Assistant Voice Assistant to Google</title>
<h1>Link Home Assistant Voice Assistant to Google</h1>
<p>By linking your account, you authorize Google to control the lights and switches you have exposed.</p>
<p role="alert">${message}</p>
<form method="post"><label>Owner password
<input type="password" name="password" autocomplete="current-password" required autofocus></label>
<button>Agree and link</button></form></html>`;

export function createGoogleHomeRouter(
  config: GoogleHomeConfig,
  now: () => number = Date.now
): express.Router {
  const router = express.Router();
  const grants = new GoogleHomeGrants(config, now);
  const fulfillment = new GoogleHomeFulfillment(config.entityIds, () => grants.revoke(), now);
  const failedLogins = createLimiter(5, 15 * 60_000, now);
  const failedTokenRequests = createLimiter(20, 60_000, now);
  const tokenRequests = createLimiter(60, 60_000, now);
  const intents = createLimiter(300, 60_000, now);
  const form = express.urlencoded({ extended: false, limit: "8kb" });

  router.use((_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    next();
  });

  /** Never redirect until both the client and the exact redirect URI are verified. */
  const authorizeRequest = (req: Request, res: Response) => {
    const parsed = authorizeSchema.safeParse(req.query);
    if (
      !parsed.success ||
      parsed.data.client_id !== config.clientId ||
      !config.redirectUris.includes(parsed.data.redirect_uri)
    ) {
      res.status(400).type("text").send("Invalid account linking request.");
      return undefined;
    }
    return parsed.data;
  };

  router.get("/authorize", (req, res) => {
    if (authorizeRequest(req, res)) res.type("html").send(loginPage());
  });

  router.post("/authorize", form, (req, res) => {
    const request = authorizeRequest(req, res);
    if (!request) return;
    if (failedLogins.exceeded()) {
      res.status(429).set("Retry-After", "900").type("html")
        .send(loginPage("Too many attempts. Try again in 15 minutes."));
      return;
    }
    const password: unknown = req.body?.password;
    if (typeof password !== "string" || !sameSecret(password, config.ownerPassword)) {
      failedLogins.hit();
      console.warn("[GoogleHome] Account linking login failed");
      res.status(401).type("html").send(loginPage("Incorrect password."));
      return;
    }
    const redirect = new URL(request.redirect_uri);
    redirect.searchParams.set("code", grants.issueCode(request.redirect_uri));
    redirect.searchParams.set("state", request.state);
    res.redirect(redirect.toString());
  });

  router.post("/token", form, (req, res) => {
    const client = clientSchema.safeParse(req.body);
    const idMatches = sameSecret(client.data?.client_id ?? "", config.clientId);
    const secretMatches = sameSecret(client.data?.client_secret ?? "", config.clientSecret);
    const authenticated = idMatches && secretMatches;
    const limiter = authenticated ? tokenRequests : failedTokenRequests;
    if (limiter.exceeded()) {
      res.status(429).set("Retry-After", "60").json({ error: "temporarily_unavailable" });
      return;
    }
    limiter.hit();

    const request = tokenSchema.safeParse(req.body);
    // Google requires invalid_grant for every rejected token request.
    if (!authenticated || !request.success) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    const issued = request.data.grant_type === "authorization_code"
      ? grants.exchangeCode(request.data.code, config.clientId, request.data.redirect_uri)
      : { accessToken: grants.refresh(request.data.refresh_token, config.clientId), refreshToken: undefined };
    if (!issued?.accessToken) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    res.json({
      token_type: "Bearer",
      access_token: issued.accessToken,
      refresh_token: issued.refreshToken,
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
    });
  });

  // An unreadable body continues as an invalid one, after the token check.
  const unreadableBody: ErrorRequestHandler = (_error, req, _res, next) => {
    req.body = undefined;
    next();
  };
  router.post("/", express.json({ limit: "64kb" }), unreadableBody, async (req: Request, res: Response) => {
    const requestId = typeof req.body?.requestId === "string" ? req.body.requestId : "";
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!token || !grants.isAccessTokenValid(token)) {
      // Google refreshes its access token on 401.
      res.status(401).set("WWW-Authenticate", 'Bearer error="invalid_token"')
        .json(errorResponse(requestId, "authFailure"));
      return;
    }
    if (intents.exceeded()) {
      res.json(errorResponse(requestId, "transientError"));
      return;
    }
    intents.hit();
    res.json(await fulfillment.handle(req.body));
  });

  const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    const status = (error as { status?: number }).status;
    if (status && status < 500) {
      res.status(status).json({ error: "invalid_request" });
      return;
    }
    console.error("[GoogleHome] Request failed:", safeErrorDetails(error));
    res.status(500).json({ error: "server_error" });
  };
  router.use(errorHandler);

  return router;
}
