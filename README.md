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

#### Backend Environment (`service/.env`)

Add an optional `resourceName` to any model setting to route it to a specific Azure OpenAI resource. This works for text and vision tiers, Home Assistant, GPT Live, embeddings, and evaluation judges and reviewers. For example, to keep text calls on the default resource and send voice to another resource, use the following settings.

```dotenv
AZURE_OPENAI_RESOURCE_NAME=text-east
AZURE_OPENAI_API_KEY=<text-resource-key>
AI_MODEL_LIVE='{"model":"gpt-live-1","resourceName":"voice-east","apiKey":"<voice-resource-key>"}'
```

Use the resource name alone, without a URL. Each explicitly configured model without `resourceName` uses `AZURE_OPENAI_RESOURCE_NAME` (or the existing endpoint fallback). An inherited tier retains its parent's resource. The service looks for `AZURE_OPENAI_API_KEY_<RESOURCE>` with the name uppercased and hyphens replaced by underscores, then uses `AZURE_OPENAI_API_KEY` if absent. Set the matching key for each distinct resource. Only `AI_MODEL_LIVE` accepts an inline `apiKey`. It takes precedence over both environment key fallbacks and applies only to the voice WebSocket. Keep the value private and restart the backend after edits.

```env
HOME_ASSISTANT_URL=http://your-ha-instance:8123
HOME_ASSISTANT_TOKEN=your_ha_long_lived_access_token
SPEECH_KEY=your_azure_speech_key
SPEECH_REGION=your_azure_speech_region
API_KEY=your_openai_or_azure_openai_key
OPEN_AI_BASE_URL=your_azure_openai_endpoint
AZURE_OPENAI_API_DEPLOYMENT_NAME=your_deployment_name
OPENAI_RESPONSES_API_VERSION=2024-02-15-preview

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
`notEquals` against a string, number or boolean. Missing attributes and
unknown/unavailable devices do not trigger announcements.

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

Deploy `gpt-live-1` in Azure Foundry and set `AI_MODEL_LIVE` to its deployment name. The application uses the existing `AI_MODEL_ADVANCED` for delegated reasoning; no separate GPT Live backend deployment is required. Optionally set `GPT_LIVE_VOICE` (defaults to `marin`). The optional `resourceName` and `apiKey` in `AI_MODEL_LIVE` apply to the voice socket independently of delegated reasoning. `AI_MODEL_LIVE_BACKEND`, `AI_MODEL_REALTIME`, and `AI_MODEL_TRANSCRIBE` are not used for browser voice. The independent native Realtime evaluation adapter retains its legacy settings.

The internal `/api/realtime-chat` route is retained for browser compatibility. GPT Live has no authoritative turn-completed event: transcript display and speech completion use silence-based grouping. Client delegation waits for a delegation event and 800 ms without new transcript fragments before running a request. Browser-submitted wake-word text goes through the same AI SDK adapter. Delegation IDs correlate replies, repeated IDs are ignored, and requests run in order. The command mic stops after 30 seconds, while agent work, speech streaming, and queued playback continue to completion. Wake-word listening resumes after the reply finishes; Stop still silences it immediately. Muted sessions close only after work and speech settle.

### Apple Shortcut

Apple devices on the home network can invoke the same assistant capabilities
through the `Ask Assistant` personal Shortcut. The checked-in workflow contains
a local-URL placeholder; local packaging injects that URL and produces an
ignored, signed `.shortcut` file. See
[`docs/apple-shortcuts.md`](docs/apple-shortcuts.md) for setup and safety notes.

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

`ONLINE_EVAL_ENABLED=false` disables this worker. `AI_MODEL_HOME_ASSISTANT` controls downstream device-command translation and defaults to `AI_MODEL_ADVANCED`.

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

See [service console troubleshooting](docs/console-troubleshooting.md) for gesture runtime setup, camera failures, unavailable devices, and translation diagnostics.
