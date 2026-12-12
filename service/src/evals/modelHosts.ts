import { azureResource } from "../azureResource";
import { AI_MODEL_ADVANCED_RESOURCE_NAME } from "../config";
import { parseModelSettings } from "../modelSettings";

// Restrict each worker to its judges and, for simulations, the selected adapter.
export function evalModelHosts(judges: string[], agentId?: string): string[] {
  const resources = judges.map(model => parseModelSettings(model)?.resourceName);
  if (agentId) resources.push(AI_MODEL_ADVANCED_RESOURCE_NAME);
  return resources.map(resource => `${azureResource(resource).resourceName}.openai.azure.com`);
}
