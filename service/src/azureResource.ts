import { AZURE_OPENAI_API_KEY, AZURE_OPENAI_RESOURCE_NAME } from "./config";

export function azureResource(override?: string, keyOverride?: string) {
  const resourceName = (override ?? AZURE_OPENAI_RESOURCE_NAME)?.trim().toLowerCase();
  if (!resourceName || !/^[a-z0-9][a-z0-9-]*$/.test(resourceName)) {
    throw new Error("Configure a valid Azure OpenAI resourceName or AZURE_OPENAI_RESOURCE_NAME");
  }
  const keyName = "AZURE_OPENAI_API_KEY_" + resourceName.toUpperCase().replace(/-/g, "_");
  const apiKey = keyOverride || process.env[keyName]?.trim() || AZURE_OPENAI_API_KEY;
  if (!apiKey) throw new Error(`Configure ${keyName} or AZURE_OPENAI_API_KEY`);
  return { resourceName, apiKey };
}
