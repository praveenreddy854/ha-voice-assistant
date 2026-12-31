import path from "node:path";
import { registerLogSecret } from "../logSanitizer";
import { DEVICE_KINDS } from "./devices";

export interface GoogleHomeConfig {
  clientId: string;
  clientSecret: string;
  ownerPassword: string;
  redirectUris: string[];
  entityIds: string[];
  grantFile: string;
}

const ENTITY_ID = new RegExp(`^(${Object.keys(DEVICE_KINDS).join("|")})\\.[a-z0-9_]+$`);

/** Returns undefined, leaving every route unmounted, unless all settings are valid. */
export function loadGoogleHomeConfig(
  env: NodeJS.ProcessEnv = process.env
): GoogleHomeConfig | undefined {
  const projectId = env.GOOGLE_HOME_PROJECT_ID?.trim() ?? "";
  const clientId = env.GOOGLE_HOME_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.GOOGLE_HOME_CLIENT_SECRET ?? "";
  const ownerPassword = env.GOOGLE_HOME_OWNER_PASSWORD ?? "";
  const entityIds = (env.GOOGLE_HOME_ENTITY_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (!projectId && !clientId && !clientSecret && !ownerPassword && !entityIds.length) {
    return undefined;
  }

  const invalid = [
    !/^[a-z0-9-]+$/.test(projectId) && "GOOGLE_HOME_PROJECT_ID",
    !clientId && "GOOGLE_HOME_CLIENT_ID",
    clientSecret.length < 32 && "GOOGLE_HOME_CLIENT_SECRET (at least 32 characters)",
    ownerPassword.length < 16 && "GOOGLE_HOME_OWNER_PASSWORD (at least 16 characters)",
    !(entityIds.length && entityIds.every((id) => ENTITY_ID.test(id))) &&
      "GOOGLE_HOME_ENTITY_IDS (light or switch entity IDs)",
    !env.HOME_ASSISTANT_TOKEN && "HOME_ASSISTANT_TOKEN",
  ].filter(Boolean);
  if (invalid.length) {
    console.error(`[GoogleHome] Disabled; missing or invalid: ${invalid.join(", ")}`);
    return undefined;
  }

  registerLogSecret(clientSecret);
  registerLogSecret(ownerPassword);
  return {
    clientId,
    clientSecret,
    ownerPassword,
    redirectUris: [
      `https://oauth-redirect.googleusercontent.com/r/${projectId}`,
      `https://oauth-redirect-sandbox.googleusercontent.com/r/${projectId}`,
    ],
    entityIds,
    grantFile: path.join(__dirname, "../../generated_data/google-home/grant.json"),
  };
}
