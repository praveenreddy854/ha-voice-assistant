import type { HassState } from "../types/ha";

/** Google states a command should produce, and the Home Assistant service that produces them. */
export interface DeviceAction {
  service: string;
  serviceData?: Record<string, unknown>;
  expectedStates: Record<string, unknown>;
}

export interface DeviceKind {
  type: string;
  traits: string[];
  /** Google trait states, or undefined when Home Assistant does not know them. */
  states(entity: HassState): Record<string, unknown> | undefined;
  /** Undefined means the command or its parameters are not supported. */
  action(command: string, params: Record<string, unknown>): DeviceAction | undefined;
}

const onOff: Omit<DeviceKind, "type"> = {
  traits: ["action.devices.traits.OnOff"],
  states: ({ state }) =>
    state === "on" || state === "off" ? { on: state === "on" } : undefined,
  action: (command, params) =>
    command === "action.devices.commands.OnOff" && typeof params.on === "boolean"
      ? { service: params.on ? "turn_on" : "turn_off", expectedStates: { on: params.on } }
      : undefined,
};

/**
 * Extension point: Home Assistant domain -> Google device. To support climate or
 * media devices, add an entry here; SYNC, QUERY, EXECUTE and the entity allowlist
 * all read this table.
 */
export const DEVICE_KINDS: Record<string, DeviceKind> = {
  light: { type: "action.devices.types.LIGHT", ...onOff },
  switch: { type: "action.devices.types.SWITCH", ...onOff },
};
