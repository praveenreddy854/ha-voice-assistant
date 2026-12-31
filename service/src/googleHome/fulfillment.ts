import { z } from "zod";
import { delay } from "../agents/common/utils";
import { callHAServiceDirect, fetchAllStates, getHAEntityState } from "../ha";
import { redactLogText, safeErrorDetails } from "../logSanitizer";
import type { HassState } from "../types/ha";
import { DEVICE_KINDS, type DeviceAction, type DeviceKind } from "./devices";

const HA_DEADLINE_MS = 8_000;
const STATE_CHECK_ATTEMPTS = 5;
const STATE_CHECK_INTERVAL_MS = 250;
const REQUEST_ID_TTL_MS = 10 * 60_000;
// Opaque and immutable. Multi-user support would return the token's own user ID.
const AGENT_USER_ID = "owner";

const requestSchema = z.object({
  requestId: z.string().min(1).max(256),
  inputs: z.array(z.object({ intent: z.string(), payload: z.unknown().optional() })).length(1),
});
const devicesSchema = z.array(z.object({ id: z.string() })).min(1);
const querySchema = z.object({ devices: devicesSchema });
const executeSchema = z.object({
  commands: z.array(z.object({
    devices: devicesSchema,
    execution: z.array(z.object({
      command: z.string(),
      params: z.record(z.string(), z.unknown()).default({}),
    })).min(1),
  })).min(1),
});
type ExecuteCommands = z.infer<typeof executeSchema>["commands"];

interface DeviceResult {
  status: "SUCCESS" | "OFFLINE" | "ERROR";
  errorCode?: string;
  states?: Record<string, unknown>;
}

export const errorResponse = (requestId: string, errorCode: string) => ({
  requestId,
  payload: { errorCode, status: "ERROR" },
});

const OFFLINE: DeviceResult = {
  status: "OFFLINE",
  errorCode: "deviceOffline",
  states: { online: false },
};
const failed = (errorCode: string): DeviceResult => ({ status: "ERROR", errorCode });
const isOffline = (entity: HassState): boolean =>
  entity.state === "unavailable" || entity.attributes?.restored === true;

export class GoogleHomeFulfillment {
  private readonly executions = new Map<string, {
    inputs: string;
    expiresAt: number;
    response: Promise<object>;
  }>();

  constructor(
    private readonly entityIds: string[],
    private readonly revoke: () => void,
    private readonly now: () => number = Date.now
  ) {}

  /** Returns an intent response. A failed disconnect propagates to the HTTP error handler. */
  async handle(body: unknown): Promise<object> {
    const rawId = (body as { requestId?: unknown } | undefined)?.requestId;
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(typeof rawId === "string" ? rawId : "", "hardError");
    }
    const { requestId, inputs: [{ intent, payload }] } = parsed.data;
    if (intent === "action.devices.DISCONNECT") {
      this.revoke();
      return {};
    }
    try {
      switch (intent) {
        case "action.devices.SYNC":
          return { requestId, payload: await this.sync() };
        case "action.devices.QUERY": {
          const query = querySchema.safeParse(payload);
          if (!query.success) return errorResponse(requestId, "hardError");
          return { requestId, payload: await this.query(query.data.devices.map(({ id }) => id)) };
        }
        case "action.devices.EXECUTE": {
          const execute = executeSchema.safeParse(payload);
          if (!execute.success) return errorResponse(requestId, "hardError");
          return await this.executeOnce(requestId, execute.data.commands);
        }
        default:
          return errorResponse(requestId, "functionNotSupported");
      }
    } catch (error) {
      console.error("[GoogleHome] Request failed:", safeErrorDetails(error));
      return errorResponse(requestId, "transientError");
    }
  }

  private kindOf(entityId: string): DeviceKind | undefined {
    return this.entityIds.includes(entityId) ? DEVICE_KINDS[entityId.split(".")[0]] : undefined;
  }

  private async loadStates(abortSignal: AbortSignal): Promise<Map<string, HassState>> {
    const states = await fetchAllStates({ abortSignal });
    return new Map(states.map((entity) => [entity.entity_id, entity]));
  }

  private async sync() {
    const states = await this.loadStates(AbortSignal.timeout(HA_DEADLINE_MS));
    return {
      agentUserId: AGENT_USER_ID,
      devices: this.entityIds.flatMap((id) => {
        const kind = this.kindOf(id);
        const entity = states.get(id);
        if (!kind || !entity) return [];
        return [{
          id,
          type: kind.type,
          traits: kind.traits,
          name: { name: entity.attributes?.friendly_name || id },
          willReportState: false,
        }];
      }),
    };
  }

  private async query(ids: string[]) {
    const states = await this.loadStates(AbortSignal.timeout(HA_DEADLINE_MS));
    return {
      devices: Object.fromEntries(ids.map((id) => {
        const kind = this.kindOf(id);
        const entity = states.get(id);
        if (!kind || !entity) {
          return [id, { online: false, status: "ERROR", errorCode: "deviceNotFound" }];
        }
        if (isOffline(entity)) {
          return [id, { online: false, status: "OFFLINE", errorCode: "deviceOffline" }];
        }
        const traitStates = kind.states(entity);
        return [id, traitStates
          ? { online: true, status: "SUCCESS", ...traitStates }
          : { online: true, status: "ERROR", errorCode: "transientError" }];
      })),
    };
  }

  /** A repeated request ID shares the first result, including while it is still running. */
  private executeOnce(requestId: string, commands: ExecuteCommands): Promise<object> {
    for (const [key, { expiresAt }] of this.executions) {
      if (expiresAt <= this.now()) this.executions.delete(key);
    }
    const inputs = JSON.stringify(commands);
    const previous = this.executions.get(requestId);
    if (previous) {
      return previous.inputs === inputs
        ? previous.response
        : Promise.resolve(errorResponse(requestId, "hardError"));
    }
    const response = this.execute(commands).then(
      (results) => ({ requestId, payload: { commands: results } }),
      (error) => {
        console.error("[GoogleHome] EXECUTE failed:", safeErrorDetails(error));
        return errorResponse(requestId, "transientError");
      }
    );
    this.executions.set(requestId, { inputs, expiresAt: this.now() + REQUEST_ID_TTL_MS, response });
    return response;
  }

  private async execute(commands: ExecuteCommands) {
    const abortSignal = AbortSignal.timeout(HA_DEADLINE_MS);
    const states = await this.loadStates(abortSignal);
    const results: Array<DeviceResult & { ids: string[] }> = [];
    // Groups run in order because a later one may target the same device.
    for (const { devices, execution } of commands) {
      const ids = [...new Set(devices.map(({ id }) => id))];
      results.push(...await Promise.all(ids.map(async (id) => ({
        ids: [id],
        ...await this.executeDevice(id, states.get(id), execution, abortSignal),
      }))));
    }
    return results;
  }

  private async executeDevice(
    id: string,
    entity: HassState | undefined,
    execution: ExecuteCommands[number]["execution"],
    abortSignal: AbortSignal
  ): Promise<DeviceResult> {
    const kind = this.kindOf(id);
    if (!kind || !entity) return failed("deviceNotFound");
    // Resolve everything first so an unsupported command cannot leave a partial action.
    const actions: DeviceAction[] = [];
    for (const { command, params } of execution) {
      const action = kind.action(command, params);
      if (!action) return failed("functionNotSupported");
      actions.push(action);
    }
    if (isOffline(entity)) return OFFLINE;

    try {
      for (const { service, serviceData } of actions) {
        const result = await callHAServiceDirect(
          id.split(".")[0], service, id, serviceData, { abortSignal }
        );
        if (!result.success) {
          console.error("[GoogleHome] Service call failed:", redactLogText(result.message));
          return failed("hardError");
        }
      }
    } catch (error) {
      console.error("[GoogleHome] Service call outcome is unknown:", safeErrorDetails(error));
      return failed("transientError");
    }

    // Give asynchronous state updates a short window within the shared request deadline.
    const expected = Object.assign({}, ...actions.map(({ expectedStates }) => expectedStates));
    try {
      for (let attempt = 0; attempt < STATE_CHECK_ATTEMPTS; attempt += 1) {
        if (attempt > 0) await delay(STATE_CHECK_INTERVAL_MS, abortSignal);
        const after = await getHAEntityState(id, { abortSignal });
        if (isOffline(after)) return OFFLINE;
        const current = kind.states(after);
        if (!current) return failed("transientError");
        if (Object.keys(expected).every((key) => current[key] === expected[key])) {
          return { status: "SUCCESS", states: { online: true, ...current } };
        }
      }
    } catch (error) {
      console.error("[GoogleHome] State verification failed:", safeErrorDetails(error));
    }
    return failed("transientError");
  }
}
