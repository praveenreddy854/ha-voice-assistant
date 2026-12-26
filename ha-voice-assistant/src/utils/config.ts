import { httpGet } from "../functions/httpUtils";

export async function getSpeechToken(signal?: AbortSignal) {
  const { data } = await httpGet<{ token: string; region: string }>(
    "/get-speech-token", { signal, timeout: 10_000 }
  );
  return data;
}
