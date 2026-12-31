# Service (Backend)

Node.js + TypeScript backend for the voice assistant.

## Run

```bash
npm i
npm --filter server dev
```

## Architecture

### Three-Tier Model System

The Vercel AI SDK (`ai` + `@ai-sdk/azure`) uses the deployment, region and reasoning profiles in `src/modelCatalog.ts`:

| Config export | Tier | Used For |
|---|---|---|
| `AI_MODEL_NANO` | Nano | Simple JSON extraction |
| `AI_MODEL_MINI` | Mini | HA commands, vision helpers (TV detection, screenshot analysis) |
| `AI_MODEL_ADVANCED` | Advanced | Agent loops (TV agent) |

Edit the catalog to upgrade a tier. Resource names and keys belong only in the environment. Keep `EMBEDDING_MODEL` set to the existing deployment when migrating stored vectors to the regional configuration.

### AI Service Layer (`src/ai.ts`)

Exports clean, composable functions:
- `azureProvider` — the `@ai-sdk/azure` provider instance
- `generateCompletion()` — text completion with retry
- `generateJsonCompletion()` — text → JSON with retry
- `generateVisionText()` — vision analysis with base64 image

### Agent System

Generic agent infrastructure with pluggable agent definitions:

```
Core Infrastructure (src/agents/core/)
├── agentLoop.ts      — session-based LLM tool-calling loop (AI SDK)
├── orchestrator.ts   — generic run engine: sessions, tool dispatch, external-input pause/resume
├── registry.ts       — register/lookup agent definitions by ID
└── types.ts          — AgentDefinition, AgentSession, AgentStep, AgentRunResult, etc.

TV Agent (src/agents/tv/)          — implements AgentDefinition
├── definition.ts                  — buildInitialMessage, executeTool, processExternalInput, onComplete
├── tvAgent.ts                     — backward-compat public API (wraps orchestrator)
├── tools/                         — all TV control tools (navigate, type, search, etc.)
├── skills/                        — on-demand skill files + registry
└── constants.ts                   — system prompt, tool schemas
```

**Adding a new agent:** Implement `AgentDefinition` (system prompt, tools, executeTool, buildInitialMessage) and call `registerAgent(def)`. The orchestrator handles session lifecycle, tool dispatch, and external-input pause/resume automatically.

**API endpoints:**
- `POST /api/agent/run` — generic endpoint for any registered agent
- `POST /api/runTvAgenticFlow` — backward-compat TV-specific endpoint
- `GET /api/agent/list` — list registered agent IDs

The agent loop (`src/agents/core/agentLoop.ts`) is session-based with external tool execution. Tools are defined without `execute` functions — the caller handles execution and returns results. A built-in `complete_task` tool signals loop completion.

### Offline evaluations (`src/evals/`)

`registry.ts` registers TV (`tv`), ScheduledTask (`scheduled_task`) and Realtime (`realtime`) evaluations. Each supplies a pure scenario catalog, isolated simulated adapter and retained-run loader. The shared worker, scheduler, storage, judge and dashboard select an agent explicitly; legacy commands default to TV.

TV and ScheduledTask simulations reuse the production model loop and schemas with all live executors stripped. ScheduledTask uses a fixed fixture clock and isolated storage. Realtime simulations use the actual configured Realtime deployment with text input/output and simulated tool results, not a replacement chat model. They do not assess audio quality or start real jobs.

```bash
npm run eval:simulated -- --agent scheduled_task
npm run eval:simulated -- --agent realtime
npm run eval:recorded -- --agent scheduled_task COMPLETED_SESSION_ID
npm run eval:calibrate -- --agent realtime
```

The dashboard at `/dashboards/evals` scopes runs, selections, baselines and alerts by agent. Daily simulated suites run sequentially from 3 a.m. America/New_York under one worker. TV recorded runs also have a default-on 1 a.m. schedule and evidence-grounded 0-100 task scoring; ScheduledTask and Realtime recorded evals remain on demand and categorical. Recorded evaluation only reads terminal production traces (plus optional TV Cosmos evidence) and never replays actions. See `docs/offline-evals.md` and `docs/offline-eval-testing.md`.

`telemetry.ts` captures per-trial turns, provider requests, tool calls/executions/rejections, reported tokens, and monotonic latency. TV/ScheduledTask use opt-in AI SDK observation middleware; Realtime records native response and tool events. Handled execution errors retain partial assessments without invoking the judge. Full transcripts are stored only with run details, not lightweight summaries or duplicate judge inputs. The portal exposes trial diagnostics, JSON export, and attempt-separated batch aggregates; unknown usage/pricing remains unavailable.

### Key Directories

- `src/agents/core/` — Generic agent infrastructure: loop, orchestrator, registry, types
- `src/agents/tv/` — TV agent: definition, tools, skills, constants, image processing, teaching mode
- `src/agents/common/` — Shared utilities (keyboards, errors, screenshot store)
- `src/prompts/` — System prompt templates (HOMEASSISTANT.md, SCHEDULEDTASK.md, TVAGENT.md)

### Telemetry Logs

Agent telemetry is written to daily JSONL files in `service/logs/`:
- Filename format: `service-telemetry-YYYY-MM-DD.jsonl` (e.g., `service-telemetry-2026-04-14.jsonl`)
- Each line is a JSON object with `timestamp`, `traceId`, `spanId`, `name`, `attributes`, etc.
- Key span types: `agent.step.llm` (LLM steps with tool calls), `agent.tool.execute` (tool executions), `telemetry.event` (lifecycle events)
- Tool calls are in `attributes["agent.step.tool_calls"]` as a JSON string array
- To inspect recent agent behavior, read the latest daily log file in `service/logs/`

## Required Environment Variables

Non-secret values (region, Cosmos names, schedules) are in `settings.json` under `env`; put only secrets, account names and device identifiers in `.env`, which overrides it. Models are in `src/modelCatalog.ts`. Hosted telemetry and eval links are in `settings.json` too; see the root `AGENTS.md`.

```
AZURE_OPENAI_API_KEY_EUS=
AZURE_OPENAI_RESOURCE_NAME_EUS=
AZURE_OPENAI_API_KEY_EUS2=
AZURE_OPENAI_RESOURCE_NAME_EUS2=
HOME_ASSISTANT_URL=
HOME_ASSISTANT_TOKEN=
HOME_ASSISTANT_DEVICES=            # comma-separated device prefixes
AZURE_SPEECH_KEY=
```
