import { azureResource } from "../azureResource";
import { parseModelSettings } from "../modelSettings";

// Resolve only the selected judges and simulated deployments. Plain names use the default resource.
export function evalModelHosts(models: (string | undefined)[]): string[] {
  const hosts = models.map(model => {
    const { resourceName } = azureResource(parseModelSettings(model)?.resourceName);
    return `${resourceName}.openai.azure.com`;
  });
  return [...new Set(hosts)];
}
