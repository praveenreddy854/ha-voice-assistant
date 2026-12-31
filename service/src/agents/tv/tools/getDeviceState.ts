import { z } from "zod";
import { TvToolDefinition, ToolExecutionResult, ToolExecutionContext } from "./types";
import { getKnownDeviceStates } from "../../../ha";
import { TV_AGENT_DEVICES } from "../../../config";

export const inputSchema = z.object({
  device_name: z.string().optional().describe(
    "Optional: The device name or its remote/media_player entity ID, copied from the supplied device states (e.g., 'living_room_tv' or 'remote.living_room_tv'). If not provided, returns all TV-related device states."
  ),
  reason: z.string().describe(
    "Why you need device state (e.g., 'to check if TV is on', 'to verify playback started')."
  ),
});

export type GetDeviceStateInput = z.infer<typeof inputSchema>;

async function execute(args: GetDeviceStateInput, context: ToolExecutionContext): Promise<ToolExecutionResult> {
  const parsed = inputSchema.parse(args);
  // "remote.example_tv" and "example_tv" name the same target.
  const deviceName = parsed.device_name?.trim().replace(/^(remote|media_player)\./, "");
  // Block commands before fetching, so a failed inventory request also leaves
  // the named target unresolved. Only an exact match below clears it.
  if (deviceName) context.targetResolution?.unresolvedDeviceNames.add(deviceName);
  const allDeviceStates = await getKnownDeviceStates();
  let deviceStates;
  let observationPrefix;

  if (deviceName) {
    deviceStates = allDeviceStates.filter((s) => {
      const entityParts = s.entity_id.split(".");
      if (entityParts.length < 2) return false;
      const entityName = entityParts[1];
      // Match exact name or related sensors (e.g., "appletv" matches "appletv_keyboard_focused")
      return entityName === deviceName || entityName.startsWith(deviceName + "_");
    });

    observationPrefix = `Device states for ${deviceName}`;

    // A numbered sibling or associated sensor is not proof that the named TV
    // exists. Require the exact remote/media-player stem before including its
    // related state in the response.
    const exactTarget = deviceStates.some(s =>
      s.entity_id === `remote.${deviceName}` ||
      s.entity_id === `media_player.${deviceName}`);
    if (!exactTarget) {
      const availableDevices = allDeviceStates
        .filter((s) => {
          const name = s.entity_id.split(".")[1];
          return TV_AGENT_DEVICES.some((d) => name === d || name.startsWith(d + "_"));
        })
        .map((s) => s.entity_id.split(".")[1])
        .filter((name, index, arr) => arr.indexOf(name) === index)
        .join(", ");

      return {
        observation: `Device with name '${deviceName}' not found. Target remains unresolved; ask the user to clarify the device before issuing commands. Available device names are discovery hints, not verified aliases: ${availableDevices}`,
        needsScreenshot: false,
        toolSuccess: false,
      };
    }
    context.targetResolution?.unresolvedDeviceNames.delete(deviceName);
  } else {
    deviceStates = allDeviceStates.filter((s) => {
      const entityName = s.entity_id.split(".")[1];
      return TV_AGENT_DEVICES.some((d) => entityName === d || entityName.startsWith(d + "_"));
    });
    observationPrefix = "TV device states";
  }

  return {
    observation: `${observationPrefix} retrieved: ${JSON.stringify(
      deviceStates.map((s) => ({
        entity_id: s.entity_id,
        state: s.state,
        attributes: s.attributes,
      })),
      null,
      2
    )}`,
    needsScreenshot: false,
    toolSuccess: true,
  };
}

export const definition: TvToolDefinition = {
  name: "get_device_state",
  description:
    "Get the current state of specific Home Assistant devices (TV, media players, etc.). Use this to check power state, playback status, volume, etc. Returns device states immediately without requiring a screenshot.",
  inputSchema,
  execute,
};
