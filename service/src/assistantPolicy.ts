import type { HassServiceCommand, HassState } from "./types/ha";

export type ConfirmationDecision = "confirmed" | "declined" | "unclear";

export function needsActionConfirmation(command: string): boolean {
  const normalized = command.trim().toLowerCase();
  const stateQuestion = /^(?:is|are|was|were)\b/.test(normalized);
  const protectedOpening =
    !stateQuestion &&
    /\b(open|unlock)\b/.test(normalized) &&
    /\b(front door|back door|garage door|garage)\b/.test(normalized);
  const bulkDestructive =
    /\b(cancel|delete|remove|clear|turn off|shut off|disable)\b/.test(
      normalized
    ) && /\b(all|every|everything|entire|whole)\b/.test(normalized);
  return protectedOpening || bulkDestructive;
}

export function classifyConfirmationAnswer(answer: string, disclosedAction?: string): ConfirmationDecision {
  const normalized = answer.trim().toLowerCase().replace(/\s+/g, " ");
  if (
    /^(?:yes|yeah|yep|confirm|confirmed|do it|go ahead|proceed|please do|open it|unlock it)(?:,? please)?[.!]?$/.test(
      normalized
    )
  ) {
    return "confirmed";
  }
  if (
    /^(?:no|nope|cancel|stop|do not|don't|never mind|nevermind)[.!]?$/i.test(
      normalized
    )
  ) {
    return "declined";
  }
  // A restatement can approve only the one action the server actually disclosed.
  // The resolved plan still must match at execution.
  const restatement = normalized.match(/^(?:yes|yeah|yep)(?:,\s*|\s+)(.+)$/)?.[1];
  if (disclosedAction && restatement && !/\b(?:no|not|never|except|instead|rather|but|also)\b|n['’]t\b/.test(restatement)) {
    const normalizeAction = (value: string) => value
      .toLowerCase().replace(/["“”]/g, "").replace(/[.!?]+$/, "")
      .replace(/\b(?:the|a|an|only)\b/g, "").replace(/\s+/g, " ").trim();
    if (normalizeAction(restatement) === normalizeAction(disclosedAction)) return "confirmed";
  }
  return "unclear";
}

export interface HAActionReview {
  /** Identifies the exact resolved call, so an approval cannot cover another one. */
  key: string;
  description: string;
  needsConfirmation: boolean;
}

/** Returns why the resolved actions may not run, or undefined to allow them. */
export type HAAuthorizer = (
  actions: HAActionReview[]
) => Promise<string | undefined>;

const ROUTINE_MEMBER = /^(?:light|media_player|fan|climate|humidifier)\.|^switch\.(?!.*(?:door|gate|garage|lock))/;
// These services run configuration whose effects the service cannot see.
const OPAQUE_SERVICES = new Set(["script", "scene", "shell_command", "rest_command", "python_script", "mqtt"]);
const WINDOW_COVERING = /\b(?:blinds?|curtains?|shades?|shutters?|awnings?|drapes?)\b/;
const OPENER_NAME = /\b(?:garage|door|gate|door lock)(?: (?:open|unlock|opener|relay|release))?(?: (?:switch|button|#?[0-9]+))*$/;

function isEntryOpener(entityId: string, state?: HassState): boolean {
  const objectId = entityId.split(".")[1] ?? "";
  return [objectId, state?.attributes.friendly_name ?? ""]
    .some((name) => OPENER_NAME.test(name.toLowerCase().replace(/[_\s-]+/g, " ").trim()));
}

function isProtectedHAAction(
  command: HassServiceCommand,
  state?: HassState,
  states?: ReadonlyMap<string, HassState>
): boolean {
  const [serviceDomain, service] = command.url_path.split("/");
  const [domain, objectId = ""] = command.entity_id.split(".");
  const names = [objectId.replace(/_/g, " "), state?.attributes.friendly_name ?? ""]
    .map((name) => name.trim().toLowerCase());
  if (OPAQUE_SERVICES.has(serviceDomain) && serviceDomain !== domain) return true;
  switch (domain) {
    case "scene":
    case "group": {
      if (domain === "scene" && service !== "turn_on") return true;
      // Home Assistant exposes members of its own scenes; others stay opaque.
      const members = state?.attributes.entity_id;
      return !(
        Array.isArray(members) &&
        members.length > 0 &&
        members.every((id) => {
          if (typeof id !== "string" || !ROUTINE_MEMBER.test(id)) return false;
          const member = states?.get(id);
          return member !== undefined && (!id.startsWith("switch.") || !isEntryOpener(id, member));
        })
      );
    }
    case "script":
      return service !== "turn_off";
    case "automation":
      return service === "trigger";
    case "lock":
      return command.url_path !== "lock/lock";
    case "alarm_control_panel":
      return !service.startsWith("alarm_arm");
    case "cover":
      if (/^(?:close|stop)_cover/.test(service)) return false;
      return state?.attributes.device_class
        ? /^(?:garage|door|gate)$/.test(state.attributes.device_class)
        : !names.some((name) => WINDOW_COVERING.test(name));
    case "switch":
    case "button":
    case "input_button":
    case "input_boolean":
      return isEntryOpener(command.entity_id, state);
    default:
      return false;
  }
}

function canonicalServiceData(data: HassServiceCommand["service_data"]): string {
  return JSON.stringify(data ?? {}, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map((key) => [key, fields[key]]));
  });
}

function describeHAAction(command: HassServiceCommand, name: string): string {
  const domain = command.entity_id.split(".")[0];
  if (domain === "script") {
    const service = command.url_path.split("/")[1];
    const operation = service === "turn_off" ? "stop" : service === "toggle" ? "toggle" : "run";
    return `${operation} the script "${name}"`;
  }
  if (domain === "scene") return `activate the scene "${name}"`;
  const { position, temperature } = command.service_data ?? {};
  if (command.url_path === "cover/set_cover_position" && Number.isFinite(position)) {
    return `set "${name}" to ${position}% open`;
  }
  if (command.url_path === "climate/set_temperature" && Number.isFinite(temperature)) {
    return `set the temperature of "${name}" to ${temperature} degrees`;
  }
  const verb = command.url_path.split("/")[1].replace(/_/g, " ");
  return `${verb} "${name}"`;
}

/**
 * Review a resolved Home Assistant call. Unlike needsActionConfirmation, this
 * sees what will run, so harmless wording such as "good night" cannot hide it.
 */
export function reviewHAAction(
  command: HassServiceCommand,
  state?: HassState,
  states?: ReadonlyMap<string, HassState>
): HAActionReview {
  const name = state?.attributes.friendly_name || command.entity_id;
  return {
    key: `${command.url_path} ${command.entity_id} ${canonicalServiceData(command.service_data)}`,
    description: describeHAAction(command, name),
    needsConfirmation: isProtectedHAAction(command, state, states),
  };
}

export function confirmationRequest(
  actions: HAActionReview[],
  requireConfirmation = false
): { key: string; summary: string } | undefined {
  if (actions.length === 0 || (!requireConfirmation && !actions.some((action) => action.needsConfirmation))) {
    return undefined;
  }
  return {
    key: JSON.stringify(actions.map((action) => action.key)),
    summary: actions.map((action) => action.description).join(" and "),
  };
}
