import { afterEach, expect, test, vi } from "vitest";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

test("a trailing slash in the configured API base does not double the path separator", async () => {
  vi.stubEnv("VITE_API_BASE_URL", "https://voice.example.test/custom/api/");
  vi.resetModules();
  const axios = (await import("axios")).default;
  const get = vi.spyOn(axios, "get").mockResolvedValue({ data: {} });
  const { httpGet } = await import("./httpUtils");
  await httpGet("/get-speech-token");
  expect(get.mock.calls[0][0]).toBe("https://voice.example.test/custom/api/get-speech-token");
});
