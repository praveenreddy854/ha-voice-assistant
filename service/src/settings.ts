import dotenv from "dotenv";
import { readFileSync } from "node:fs";
import path from "node:path";

/** Fill unset variables from settings.json's env section. */
export function applySettings(settings: Record<string, string | number | boolean>, env: NodeJS.ProcessEnv = process.env): void {
  for (const [key, value] of Object.entries(settings)) {
    env[key] ??= String(value);
  }
}

/** Precedence: process environment, then .env, then the tracked non-secret settings.json. */
export function loadEnvironment(): void {
  dotenv.config({ quiet: true });
  applySettings(JSON.parse(readFileSync(path.join(__dirname, "../settings.json"), "utf8")).env);
}
