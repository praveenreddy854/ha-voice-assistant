# Alexa custom skill setup

A private Alexa custom skill can send spoken commands to the same Text Assistant
used by the Apple Shortcut:

> Alexa, ask my assistant to turn on the bathroom light

Alexa calls `POST /api/integrations/alexa`. The service verifies the request,
runs the command through the shared Text Assistant session layer, and returns
the spoken result. Alexa never receives Home Assistant credentials.

Amazon does not allow a generic one-word invocation name such as “assistant”, so
the checked-in model uses “my assistant”. See Amazon's
[invocation name rules](https://developer.amazon.com/en-US/docs/alexa/custom-skills/choose-the-invocation-name-for-a-custom-skill.html)
before changing it.

## Safety boundary

**Expose only this one path.** Alexa needs a public HTTPS endpoint, but every
other route in this service is unauthenticated and LAN-only. Do not port-forward
the service port. Put an HTTPS reverse proxy in front that forwards the exact
path `/api/integrations/alexa` and refuses everything else.

**Keep the skill in development and do not publish it.** The service checks that
a request came from Amazon for your skill, not who is speaking. Anyone who can
use the skill, including beta testers and anyone near a linked Echo, can control
the home. Protected actions still ask for a spoken confirmation.

Before running anything, the service rejects requests with HTTP 400 unless:

- the `Signature-256` header matches the exact request body, using a current
  `echo-api.amazon.com` certificate from Amazon's URL that chains to a trusted
  root;
- the timestamp is within 150 seconds;
- the skill ID matches `ALEXA_SKILL_ID`;
- the request ID has not been used before.

Used request IDs are kept in memory, so they are forgotten on restart. Commands
are limited to 30 per minute.

## Set up HTTPS

Alexa requires port 443 and a certificate from an Amazon-trusted authority
(Let's Encrypt is one option) whose subject alternative names include your
domain. An nginx example, with placeholder names:

```nginx
server {
  listen 443 ssl;
  server_name alexa.example.com;
  ssl_certificate     /etc/letsencrypt/live/alexa.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/alexa.example.com/privkey.pem;

  location = /api/integrations/alexa {
    limit_except POST { deny all; }
    client_max_body_size 128k;
    proxy_pass http://127.0.0.1:3005;
  }

  location / { return 404; }
}
```

The proxy must pass the body through unchanged. The service also needs outbound
HTTPS to `s3.amazonaws.com` to fetch Amazon's signing certificate, and an
accurate clock.

From outside the home network, check the boundary:

```bash
curl -i -X POST https://alexa.example.com/api/integrations/alexa   # 400
curl -i https://alexa.example.com/                                 # 404
curl -i https://alexa.example.com/api/agent/list                   # 404
```

## Create the skill

1. In the [Alexa developer console](https://developer.amazon.com/alexa/console/ask),
   create a skill with the **Custom** model, **Provision your own** hosting, and
   the **English (US)** locale. Use the same Amazon account as your Echo.
2. Under **Interaction Model > JSON Editor**, paste
   [`en-US.json`](../service/alexa/skill-package/interactionModels/custom/en-US.json),
   then save and build the model.
3. Under **Endpoint**, choose **HTTPS**, enter
   `https://<your-domain>/api/integrations/alexa` as the default region, and
   select the option for a certificate from a trusted certificate authority.
4. Copy the skill ID (`amzn1.ask.skill...`) into `service/.env` and restart:

   ```dotenv
   ALEXA_SKILL_ID=amzn1.ask.skill.your-id
   ```

[`skill.json`](../service/alexa/skill-package/skill.json) is the matching
manifest for anyone using the ASK CLI. Replace its placeholder endpoint first.

| Variable | Purpose |
|---|---|
| `ALEXA_SKILL_ID` | The only skill accepted. When empty, the endpoint is not mounted and returns 404. |

## What to expect

- **Slow commands:** Alexa allows about eight seconds per response. If a command
  is not finished after about six, Alexa says it cannot confirm the result yet
  and asks whether to check again. “Yes” reports on the same request and never
  runs it again. “No” leaves it running. “Stop” aborts it, although part of it
  may already have run.
- **One request at a time:** a new command given while one is unfinished is not
  started, and Alexa says so.
- **Questions and confirmations:** Alexa keeps the session open for the answer.
  Cancelling, or leaving without answering, drops the unconfirmed action.
- **Leaving early:** work that is still running continues, up to the shared
  two-minute limit, but its result is not spoken.
- **Recognition:** Alexa's free-form `AMAZON.SearchQuery` slot needs a fixed
  carrier phrase, which would not fit “turn on…” and “is the…” alike. The model
  uses a custom slot with sample commands instead. Alexa accepts other phrases,
  but favors the samples. If it mishears your commands, add similar examples to
  `ASSISTANT_COMMAND` in the console. Keep private names out of the repository.

Alexa has its own short conversation history, separate from the browser and
Apple Shortcut. Persistent agent memory is shared.

## Test

Automated tests mock execution and sign requests with a throwaway certificate
authority. They need the `openssl` command:

```bash
cd service
npx tsx --test tests/alexaRouter.test.ts
```

For a live check, set the console's **Test** tab to **Development**. This runs
real commands, so begin with something harmless:

1. “open my assistant”, then “help”, then “stop”.
2. “ask my assistant to turn on the bathroom light”.
3. A protected action such as “unlock the front door”; answer “no”.
4. A slow command, to hear the unfinished response and “yes” to check again.

Repeat on an Echo signed in to the same account.

## Rotate or disable

There is no shared secret: Amazon signs requests, and the skill ID is an
identifier. To change the skill ID, create a replacement skill, update
`ALEXA_SKILL_ID`, restart, confirm it works, and delete the old skill. Only one
ID is accepted, so the old skill stops working at the restart. Renew the TLS
certificate through your certificate authority as usual.

To disable the integration, clear `ALEXA_SKILL_ID`, restart, and remove the
proxy rule.

## Troubleshooting

Rejections are logged as `[Alexa] Request rejected:` with the reason, without
the spoken command.

- **Different skill:** `ALEXA_SKILL_ID` does not match the console.
- **Timestamp:** correct the server clock.
- **Signature does not match:** the proxy is changing the request body.
- **Certificate download failed or timed out:** allow outbound HTTPS to
  `s3.amazonaws.com`.
- **No log entry:** the request did not reach the service, or the endpoint is
  disabled. Check DNS, port 443, and the proxy.

## Why not Amazon's verifier package

`ask-sdk-express-adapter` 2.14.0, the latest release (April 2023), rejects
Amazon's published signing chain with “Certificate is not trusted” on current
Node versions. The chain ends in a cross-signed root whose legacy issuer Node no
longer ships ([upstream issue](https://github.com/alexa/alexa-skills-kit-sdk-for-nodejs/issues/745)).
`service/src/alexaRequestVerifier.ts` applies Amazon's
[documented checks](https://developer.amazon.com/en-US/docs/alexa/custom-skills/host-a-custom-skill-as-a-web-service.html)
with Node's built-in crypto, and stops at the first certificate issued by a
trusted root. It does not check certificate revocation; neither does Amazon's
package.
