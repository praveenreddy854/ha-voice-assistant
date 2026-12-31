import { callHAServiceDirect } from "../../../ha";
import { delay } from "../../common/utils";
import { getDeviceEntityState } from "./deviceStateGuard";
import { getDeviceIntegration } from "./webSearch";
import type { ToolExecutionContext } from "./types";

const CONNECT_TIMEOUT_MS = 10000;
const CONNECT_POLL_MS = 500;

/**
 * Power on a TV through its remote entity.
 *
 * The Apple TV integration reports its remote as "off" when it has no
 * connection to the device. In that state it accepts send_command and silently
 * drops it, so remote.turn_on must connect before "wakeup" can reach the device.
 */
export async function wakeDevice(
  remoteEntityId: string,
  remoteState: string,
  context: ToolExecutionContext
): Promise<{ success: boolean; message: string }> {
  const options = { abortSignal: context.abortSignal };
  if (getDeviceIntegration(remoteEntityId) === "samsungtv") {
    return callHAServiceDirect("remote", "turn_on", remoteEntityId, undefined, options);
  }

  if (remoteState.toLowerCase() === "off") {
    const connected = await callHAServiceDirect("remote", "turn_on", remoteEntityId, undefined, options);
    if (!connected.success) return connected;
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    let state = "off";
    while (state !== "on" && Date.now() < deadline) {
      await delay(CONNECT_POLL_MS, context.abortSignal);
      state = (await getDeviceEntityState(remoteEntityId, context)).state.toLowerCase();
    }
    if (state !== "on") {
      return {
        success: false,
        message: `Home Assistant could not connect to ${remoteEntityId}; check that the device has power and is on the network`,
      };
    }
  }

  return callHAServiceDirect("remote", "send_command", remoteEntityId, { command: "wakeup" }, options);
}
