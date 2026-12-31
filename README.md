# Home Assistant Voice Assistant

A modern voice-controlled smart home assistant that integrates with Home Assistant to control your smart devices through natural language voice commands. The application features a React-based frontend for user interaction and a Node.js backend service for processing commands and communicating with Home Assistant.

## 🛠️ Technology Stack

### Frontend (ha-voice-assistant/)

- **React 19** with TypeScript
- **Azure Cognitive Services Speech SDK** for voice processing
- **Axios** for HTTP requests
- **React Speech Recognition** for browser-based speech recognition
- **Create React App** with custom webpack configuration

### Backend (service/)

- **Node.js** with Express and TypeScript
- **Azure OpenAI** for natural language processing
- **Home Assistant REST API** integration
- **Azure Cosmos DB** (optional) for historical device state archiving
- **CORS** enabled for cross-origin requests

## 🚀 Getting Started

### Prerequisites

1. **Home Assistant** instance running and accessible
2. **Azure Cognitive Services** account for speech services
3. **Azure OpenAI** or **OpenAI API** access
4. **Node.js** (v16 or higher)
5. **npm** or **yarn**

### Environment Configuration

Create `.env` files in both `ha-voice-assistant/` and `service/` directories:

#### Frontend Environment (`ha-voice-assistant/.env`)

```env
REACT_APP_API_BASE_URL=http://localhost:3005
```

#### Backend Settings (`service/settings.json`) and Environment (`service/.env`)

`service/settings.json` is tracked and holds non-secret defaults (Cosmos database/container names, region, schedules) and the hosted telemetry and eval links. Deploy it beside `dist/`; the backend reads it at startup. Keep credentials, account names and device identifiers in `service/.env`. Process environment variables and `.env` override `settings.json`.

**To upgrade a model**, edit [the model catalog](service/src/modelCatalog.ts) in a PR. It maps each deployment to a Foundry region and assigns a deployment and reasoning effort to each role. GPT Live and embeddings use `eus2` (East US 2); chat, delegated reasoning, vision, HA translation and evaluation judges use `eus` (East US). These are application routes, not a list of all models Azure offers. Deploy the named model in the selected resource before rolling out a catalog change.

**To connect the resources**, put each resource's name (not its URL) and its own key in `service/.env`:

```env
AZURE_OPENAI_RESOURCE_NAME_EUS=
AZURE_OPENAI_API_KEY_EUS=
AZURE_OPENAI_RESOURCE_NAME_EUS2=
AZURE_OPENAI_API_KEY_EUS2=
```

Existing installations can continue using the unsuffixed Azure resource and key until migration. In that mode, each tier accepts a deployment name or JSON such as `{"model":"shared","resourceName":"text-east","reasoningEffort":"low"}`. Set `AZURE_OPENAI_API_KEY_TEXT_EAST` for that resource or use the default key. Only `AI_MODEL_LIVE` also accepts an inline `apiKey`. Keep secrets outside Git.

Setting any nonempty regional resource or key enables regional routing for all catalog roles. When migrating, replace the unsuffixed resource/endpoint and key settings with the matching regional pair and supply the other pair separately. Remove old `AI_MODEL_*` and eval judge/reviewer model variables: they no longer select deployments. Restart the backend. A missing regional credential fails the affected request; credentials are never borrowed from another region.

Keep your existing `EMBEDDING_MODEL` value and deploy it in East US 2. Installations that used `example.env` should retain `text-embedding-3-large`; if the variable was unset, the catalog still defaults to `text-embedding-ada-002`. To switch models later, re-embed persisted memories, TV flows, and teaching recordings so they remain searchable.

If embedding credentials are missing or misconfigured, completed TV runs still save their flow history without a similarity vector. Background memory consolidation leaves queued interactions untouched until embedding configuration is valid.

Text and vision helpers allow extra output tokens for reasoning and treat responses cut off by the token limit as failures. Evaluation records distinguish explicitly configured reasoning efforts even when they use the same deployment. Historical traces without effort metadata retain their deployment-only identity.

For a one-off offline eval, `--model` still accepts a deployment name or JSON such as `'{"model":"candidate","reasoningEffort":"low"}'`. Unlisted candidates run in `eus`; add a deployment-to-region entry to test one elsewhere. This does not change any production or judge default.

```env
HOME_ASSISTANT_URL=http://your-ha-instance:8123
HOME_ASSISTANT_TOKEN=your_ha_long_lived_access_token
SPEECH_KEY=your_azure_speech_key
SPEECH_REGION=your_azure_speech_region

# Optional: enable Azure Cosmos DB logging of device states every hour
AZURE_COSMOS_ENDPOINT=https://your-cosmos-account.documents.azure.com:443/
AZURE_COSMOS_KEY=your_cosmos_key
AZURE_COSMOS_DATABASE=your_database_name
AZURE_COSMOS_CONTAINER=your_container_name
# Optional: override the hourly schedule (defaults to top of every hour)
DEVICE_STATE_LOG_CRON=0 * * * *

# Optional: proactive AI reminders derived from the logged device-state history
PROACTIVE_REMINDERS_ENABLED=true
# Schedule for the reminder scan (defaults to half past every hour)
PROACTIVE_REMINDERS_CRON=30 * * * *
# Minutes a device must stay on/open before it earns a reminder (default 180)
PROACTIVE_REMINDER_ON_MINUTES=180
```

With the Cosmos DB values populated, the service captures Home Assistant
device states on startup and then on the defined schedule (hourly by default).
Captured records include the entity ID, friendly name, state, timestamps, and
full attribute payload to support AI-driven reminders.

### Recurring device monitoring

Device monitoring runs on the service through the existing `node-cron` library.
The laundry/vacuum-specific endpoints, browser timers and local monitoring toggles
have been removed. Device monitor definitions live in the `cron-jobs` container
in `AZURE_COSMOS_DATABASE` (override its name with `AZURE_COSMOS_CRON_JOBS_CONTAINER`).
With Cosmos configured, the service creates the container if needed, partitioned
by `/id`. It never seeds jobs. Without Cosmos credentials or with an empty
container, no device monitors run.

Use Cosmos DB Data Explorer to add, edit or delete **one item per job**, then
restart the service to apply changes. If you used the earlier JSON file, insert
each array entry as its own item before restarting; the service no longer reads
the file. The startup read and validation must succeed before background jobs or
the HTTP listener start.

Each job has a unique `id`, `entityId`, `cron`, optional IANA `timezone`, `conditions`
and an `announcement`. Set `enabled: false` to disable a job. Every condition must
match; conditions compare `state` or `attributes.<name>` using `equals` or
`notEquals` against a string, number or boolean, or using `greaterThan` or
`lessThan` (both exclusive) against a JSON number. Missing attributes and
unknown/unavailable devices do not trigger announcements. Numeric operators
parse Home Assistant's string states as decimal numbers; empty or non-numeric
readings never match.

For example, announce when a temperature stays above 28 for five minutes:

```json
{
  "id": "example-high-temperature",
  "cron": "*/30 * * * * *",
  "entityId": "sensor.example_temperature",
  "conditions": [{ "field": "state", "operator": "greaterThan", "value": 28 }],
  "minStateDurationSeconds": 300,
  "announcement": "The temperature has been above 28 degrees for five minutes."
}
```

For a door left open, use `{ "field": "state", "operator": "equals", "value": "on" }`
on its `binary_sensor` entity with `minStateDurationSeconds`.

Five-field cron expressions run at minute precision; six fields include seconds:
`* * * * * *` runs every second, `*/30 * * * * *` every 30 seconds, and
`0 9 * * *` daily at 9 AM in the job's timezone (server timezone when omitted).
Use `UTC` for second-based polling uninterrupted by daylight-saving changes.
See the [node-cron syntax reference](https://nodecron.com/cron-syntax.html).

`minStateDurationSeconds` defaults to zero. A positive value requires the current
state to have lasted that long according to Home Assistant's `last_changed`
timestamp. Switching off cancels an on-state condition without a pending browser
timer. `announcementPolicy` defaults to `oncePerState`, which announces once per
state episode per service process; `everyMatch` announces on every matching cron
run, useful for daily checks. Episode deduplication resets on service restart.

Jobs with a `greaterThan` or `lessThan` condition instead measure an episode as
the time all conditions have held, so a changing value neither restarts the
duration nor repeats the announcement. `oncePerState` announces again only after
a reading that fails the conditions. An unavailable or non-numeric reading
restarts the duration but does not by itself allow another announcement. The
duration starts from `last_updated` at the first matching poll; crossings between
polls are not seen, so poll more often than the shortest change that matters. A
value already past the threshold at startup is announced. There is no hysteresis:
a value hovering around the threshold can announce on each crossing, which a
positive `minStateDurationSeconds` reduces.

Monitor reads, snapshot capture/persistence, and reminder Cosmos queries time out after 10 seconds.
Cosmos initialization and operations receive shutdown cancellation; a failed initialization can retry on a later tick. Each job skips ticks while a previous run
is active, and shutdown destroys schedules and aborts monitor reads. These are
process-local jobs: run one scheduler instance for a household. Missed ticks are
not replayed. The existing durable, voice-created ScheduledTasks keep their own
firing path. Announcements use the existing SSE stream and need a connected
browser for speech playback.

Proactive reminder summaries also have a 10-second model deadline, then use the
existing deterministic reminder fallback. Shutdown cancels model requests and
suppresses announcements; cancelled evaluations leave the episode eligible.

### Installation & Setup

1. **Clone the repository**

   ```bash
   git clone <repository-url>
   cd ha-voice-assistant
   ```

2. **Install dependencies for both projects**

   ```bash
   # Install frontend dependencies
   cd ha-voice-assistant
   npm install

   # Install backend dependencies
   cd ../service
   npm install
   ```

3. **Build the backend service**
   ```bash
   cd service
   npm run build
   ```

### Running the Application

#### Development Mode

1. **Start the backend service**

   ```bash
   cd service
   npm run dev
   ```

   The backend will run on `http://localhost:3005`. Open this address for links to the evals dashboard, telemetry trace explorer, and performance dashboards.

2. **Start the frontend application**
   ```bash
   cd ha-voice-assistant
   npm start
   ```
   The frontend will run on `http://localhost:3000`

#### Production Mode

1. **Build and start backend**

   ```bash
   cd service
   npm run build
   npm start
   ```

2. **Build and serve frontend**
   ```bash
   cd ha-voice-assistant
   npm run build
   # Serve the build folder with your preferred web server
   ```

## 🎯 Usage

1. **Open the application** in your browser at `http://localhost:3000`
2. **Click the start speech recognition button** and say the wake word "assistant" or "hey assistant" to start voice recognition. This uses react-speech-recognition package for continuous listening for wake word detection. Once wake word is detected, we use Azure speech services to convert your speech to text.
3. **Speak your command** naturally, such as:
   - "Turn on the living room lights"
   - "Set the thermostat to 72 degrees"
   - "Play music on Apple TV"
   - "Launch Netflix on the Samsung TV"
   - "Turn off all lights"
4. **Receive confirmation** through both text and voice responses
5. **Chat mode** for general conversation when not issuing device commands

## 🏠 Home Assistant Integration

The application integrates with Home Assistant through:

- **REST API calls** for device state retrieval and control
- **Entity discovery** to understand available devices
- **State management** for real-time device status
- **Service calls** for executing device commands

### Supported Device Types

- Lights and switches
- Media players (Apple TV, Samsung TV, etc.)
- Climate control (thermostats)
- Sensors and binary sensors
- Custom automations and scripts

## 🤖 AI-Powered Features

### GPT Live Voice Agent

After browser wake-word detection, the server streams 24 kHz PCM16 audio to GPT Live. Its full-duplex voice model delegates work to the application, whose existing AI SDK loop selects tools and Specialist agents. Existing Home Assistant tools, confirmations, ScheduledTasks, memory, and TV jobs remain server-owned.

Browser voice connects to the catalog's `live` deployment; the `advanced` profile handles delegated reasoning on its own resource. No separate GPT Live backend deployment is required. `GPT_LIVE_VOICE` selects the voice (default `marin`).

The internal `/api/realtime-chat` route is retained for browser compatibility. GPT Live has no authoritative turn-completed event: transcript display and speech completion use silence-based grouping. Client delegation waits for a delegation event and 800 ms without new transcript fragments before running a request. Browser-submitted wake-word text goes through the same AI SDK adapter. Delegation IDs correlate replies, repeated IDs are ignored, and requests run in order. The command mic stops after 30 seconds, while agent work, speech streaming, and queued playback continue to completion. Wake-word listening resumes after the reply finishes; Stop still silences it immediately. Muted sessions close only after work and speech settle.

### Apple Shortcut

Apple devices on the home network can invoke the same assistant capabilities
through the `Ask Assistant` personal Shortcut. The checked-in workflow contains
a local-URL placeholder; local packaging injects that URL and produces an
ignored, signed `.shortcut` file. See
[`docs/apple-shortcuts.md`](docs/apple-shortcuts.md) for setup and safety notes.

### Alexa Skill

An optional private Alexa custom skill sends spoken commands to the same
assistant. See [`docs/alexa-skill.md`](docs/alexa-skill.md) for setup and for
exposing only its verified endpoint.

### Google Home

Google Home can turn chosen lights and switches on and off through a
cloud-to-cloud integration. It is disabled until configured and requires an
HTTPS proxy that exposes only its own paths. See
[`docs/google-home.md`](docs/google-home.md).

### Proactive Reminders

When Azure Cosmos DB logging is enabled, a scheduled job reads the captured
device-state history and surfaces proactive, spoken reminders for situations
worth your attention — e.g. a light, switch, or fan left on, or a door/window
left open past a configurable duration (`PROACTIVE_REMINDER_ON_MINUTES`,
default 3 hours). Detected situations are phrased into a natural reminder by the
Mini model tier and delivered through the existing announcement channel (spoken
via TTS in the browser). Each on-episode is mentioned at most once. The feature
is a no-op when Cosmos DB is not configured.

### Natural Language Processing

- Converts natural language commands into Home Assistant API calls
- Understands context and device relationships
- Handles variations in command phrasing

## 🔧 API Endpoints

### Online evaluations

The backend automatically grades completed live runs in a separate worker. Open `/dashboards/evals/online` to review model cohorts, evidence, independent judge disagreements and queue health. See [configuration and recovery](docs/online-evals.md) and the [model quality audit](docs/model-quality-audit.md) based on recent live-service traces.

`ONLINE_EVAL_ENABLED=false` disables this worker. The catalog's `homeAssistant` profile controls downstream device-command translation.

Relative scheduling now uses a fixed server request timestamp. One-shot timed actions persist executable follow-up phases atomically and fire from server timers. See [timed-action semantics](docs/adr/0006-request-anchored-timed-actions.md) and [controlled model comparisons](docs/model-comparisons.md).

### Backend Service Endpoints

- `GET /` - Operations home with links to evals, telemetry, and performance dashboards
- `WS /api/realtime-chat` - Realtime Voice Agent audio/tool proxy
- `POST /api/postHACommand` - Execute Home Assistant commands

## 📝 Development

### Adding New Features

1. **Frontend changes**: Modify components in `ha-voice-assistant/src/`
2. **Backend changes**: Update services in `service/src/`
3. **New device types**: Update prompts in `service/src/prompts/`
4. **Configuration**: Modify config files for new environment variables

### Testing

```bash
# Frontend tests
cd ha-voice-assistant
npm test

# Backend tests (if implemented)
cd service
npm test
```

## 🔐 Security Considerations

- Store sensitive credentials in environment variables
- Use HTTPS in production
- Implement proper CORS policies
- Secure Home Assistant with proper authentication
- Consider rate limiting for API endpoints

## 🤝 Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Add tests if applicable
5. Submit a pull request

## 📄 License

This project is licensed under the MIT License - see the LICENSE file for details.

## 🙏 Acknowledgments

- **Microsoft Azure Cognitive Services** for speech processing
- **OpenAI** for natural language understanding
- **Home Assistant** community for the excellent smart home platform
- **React** and **Node.js** communities for the robust frameworks

---

**Note**: This is a development project. Ensure proper security measures are in place before deploying to production environments.

See [service console troubleshooting](docs/console-troubleshooting.md) for camera failures, unavailable devices, and translation diagnostics.
