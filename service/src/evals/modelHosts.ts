import { foundryConnectionFor } from "../config";
import { parseModelSettings } from "../modelSettings";

// Resolve only the selected judges and simulated deployments. Plain names use the default resource.
export function evalModelHosts(models: (string | undefined)[]): string[] {
  const hosts = models.map(model => {
    const settings = parseModelSettings(model);
    if (!settings) throw new Error("Missing evaluation model");
    return foundryConnectionFor(settings.model, settings.resourceName).hostname;
  });
  return [...new Set(hosts)];
}
