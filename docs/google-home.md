# Google Home setup

A Google Home cloud-to-cloud integration lets you say "Hey Google, turn on the
bathroom light" and have this service control the matching Home Assistant
entity. Google sends structured intents, so the service calls Home Assistant
directly and no model is involved. Version 1 supports one owner and turning
lights and switches on and off.

## Safety boundary

**Expose only these three paths to the internet.** The rest of the service has
no authentication and can control the home and return credentials.

| Path | Method | Purpose |
|------|--------|---------|
| `/api/integrations/google-home` | POST | Fulfillment |
| `/api/integrations/google-home/authorize` | GET, POST | Owner login |
| `/api/integrations/google-home/token` | POST | OAuth tokens |

Do not port-forward the service port. Put an HTTPS reverse proxy with a publicly
trusted certificate in front of it, match the paths exactly, and reject
everything else. For example, with Caddy:

```caddyfile
assistant.example.com {
	@google path /api/integrations/google-home /api/integrations/google-home/authorize /api/integrations/google-home/token
	handle @google {
		reverse_proxy 127.0.0.1:3005
	}
	handle {
		respond 404
	}
}
```

From outside the home network, check that `https://assistant.example.com/` and
`https://assistant.example.com/api/fetchAllDeviceStates` both return 404 before
linking. If the proxy logs response headers, exclude `Location`, which carries
the short-lived authorization code.

## Configure the service

Set all of these in `service/.env`, then restart. If any is missing or invalid,
none of the routes exist, and the log names the settings to fix.

| Variable | Value |
|----------|-------|
| `GOOGLE_HOME_PROJECT_ID` | Project ID from the Google Home Developer Console |
| `GOOGLE_HOME_CLIENT_ID` | An ID you create for Google, for example `openssl rand -hex 16` |
| `GOOGLE_HOME_CLIENT_SECRET` | A secret you create, at least 32 characters, for example `openssl rand -hex 32` |
| `GOOGLE_HOME_OWNER_PASSWORD` | Password you type when linking, at least 16 characters; use a unique one |
| `GOOGLE_HOME_ENTITY_IDS` | Comma-separated `light.*` and `switch.*` entity IDs |

`HOME_ASSISTANT_URL` and `HOME_ASSISTANT_TOKEN` must also be set. Google can see
and control only the listed entities. Check what each switch powers before
listing it. Google uses the Home Assistant friendly name, and the entity ID is
the stable device ID, so renaming an entity ID makes it a new device in Google.

## Configure Google

1. In the [Google Home Developer Console](https://console.home.google.com),
   create a project and copy its project ID into the service configuration.
2. Add a cloud-to-cloud integration. Select the Light and Switch device types.
3. Under account linking, enter the client ID and secret from `service/.env`,
   and these URLs on your own domain:
   - Authorization URL: `https://assistant.example.com/api/integrations/google-home/authorize`
   - Token URL: `https://assistant.example.com/api/integrations/google-home/token`
4. Leave the option to send credentials in a Basic auth header off. No scopes
   are needed.
5. Set the cloud fulfillment URL to
   `https://assistant.example.com/api/integrations/google-home` and save.
6. In the Google Home app, signed in with an account that has access to the
   project, add a device, choose the option for services that work with Google
   Home, and pick your integration (unpublished ones are marked `[test]`).
   Enter the owner password.

After changing the entity list or a friendly name, restart the service if you
edited `.env`, then say "Hey Google, sync my devices."

## Test

`npm test` in `service/` includes contract tests with Home Assistant mocked;
they do not contact Google. After linking, check for real:

1. The listed lights and switches appear in the Google Home app.
2. "Hey Google, turn on the bathroom light" changes the right device.
3. The app shows the current state after you change a device elsewhere and refresh.
4. Unlinking in the app, then linking again, asks for the owner password.

Google's [Test Suite](https://developers.home.google.com/cloud-to-cloud/test) can
run further checks.

## Behavior

- Authorization codes last 10 minutes and work once. Access tokens last one hour.
  Refresh tokens do not expire, as Google requires, but are revoked by unlinking
  or by linking again. Only one link exists at a time.
- The refresh token's SHA-256 hash is stored in
  `service/generated_data/google-home/grant.json`, which is git-ignored and
  readable only by the service user. A file works without the optional Cosmos DB,
  and one record needs no database. Access tokens stay in memory: after a restart
  Google receives a 401 and refreshes. Keep this directory when redeploying.
- A repeated `EXECUTE` request ID returns the original result for 10 minutes
  without acting again. This record is in memory and does not survive a restart.
- After Home Assistant accepts a command, the service checks for the new state
  up to five times, 250 ms apart, within the eight-second request deadline.
  It reports `SUCCESS` when the state matches, `OFFLINE` when Home Assistant
  shows the device is unavailable, and `transientError` if it cannot verify the
  new state within that window.
- Five wrong passwords block linking for 15 minutes for everyone. Limits are
  shared because all requests arrive from the proxy. Existing links keep working.
- State is polled; Report State and Request Sync are not implemented.

## Rotate credentials

- **Owner password:** change it in `.env` and restart. The existing link remains.
- **Client secret:** change it in `.env` and in the Developer Console, then
  restart. Refreshes fail while the two differ. The existing link remains.
- **Tokens, or if you suspect a leak:** unlink in the Google Home app. If you
  cannot, stop the service, delete `grant.json`, and start it. Then rotate the
  password and client secret, and link again.
- **Home Assistant token:** replace `HOME_ASSISTANT_TOKEN` and restart. Google
  never receives it.

## Extending

To add climate or media devices, add their Home Assistant domain to
`DEVICE_KINDS` in `service/src/googleHome/devices.ts` with its Google type,
traits, states and commands. A trait with attributes also needs them returned
from `sync` in `fulfillment.ts`.

For multiple users, replace the owner password with real accounts, store one
grant per user and link, attach a user ID to each code and token, return that ID
as `agentUserId`, and choose the exposed entities and request IDs per user.
