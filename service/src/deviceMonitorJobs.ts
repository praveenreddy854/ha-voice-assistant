import cron from "node-cron";
import { z } from "zod";
import { CronJobConfigurationError, isValidTimezone, type CronJobScheduler } from "./cronJobs";
import type { HassState } from "./types/ha";

const fieldSchema = z.string().regex(/^(state|attributes\.[a-zA-Z0-9_]+)$/);
const conditionSchema = z.discriminatedUnion("operator", [
  z.strictObject({
    field: fieldSchema,
    operator: z.enum(["equals", "notEquals"]),
    value: z.union([z.string(), z.number(), z.boolean()]),
  }),
  z.strictObject({
    field: fieldSchema,
    operator: z.enum(["greaterThan", "lessThan"]),
    value: z.number(),
  }),
]);

const jobsSchema = z.array(z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  enabled: z.boolean().default(true),
  cron: z.string().trim().refine(value => cron.validate(value), "Invalid cron expression"),
  timezone: z.string().refine(isValidTimezone, "Invalid timezone").optional(),
  entityId: z.string().regex(/^[a-z_]+\.[a-zA-Z0-9_]+$/),
  conditions: z.array(conditionSchema).min(1),
  minStateDurationSeconds: z.number().int().nonnegative().default(0),
  announcement: z.string().trim().min(1),
  announcementPolicy: z.enum(["oncePerState", "everyMatch"]).default("oncePerState"),
})).superRefine((jobs, context) => {
  const ids = new Set<string>();
  jobs.forEach((job, index) => {
    if (ids.has(job.id)) context.addIssue({ code: "custom", path: [index, "id"], message: "Duplicate job ID" });
    ids.add(job.id);
  });
});

export type DeviceMonitorJob = z.infer<typeof jobsSchema>[number];

export function parseDeviceMonitorJobs(input: unknown): DeviceMonitorJob[] {
  return jobsSchema.parse(input);
}

/** Startup diagnostics identify invalid fields without exposing device/config values. */
export function describeDeviceMonitorConfigError(error: unknown): Record<string, unknown> {
  if (error instanceof CronJobConfigurationError) {
    return { type: error.name, field: error.field };
  }
  if (error instanceof z.ZodError) {
    const fields = new Set(["id", "enabled", "cron", "timezone", "entityId", "conditions",
      "field", "operator", "value", "minStateDurationSeconds", "announcement", "announcementPolicy"]);
    return { type: "ZodError", issues: error.issues.slice(0, 20).map(issue => ({
      code: issue.code,
      path: issue.path.map(part => typeof part === "number" ? part : fields.has(String(part)) ? part : "[redacted]"),
    })) };
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599) {
    return { type: "Error", statusCode: code };
  }
  return { type: error instanceof Error ? "Error" : "UnknownError" };
}

/** HA states are strings; Number() alone would accept "", whitespace and hex. */
function parseReading(value: unknown): number | undefined {
  if (typeof value === "string" && !/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(value)) return undefined;
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const reading = Number(value);
  return Number.isFinite(reading) ? reading : undefined;
}

interface MonitorDependencies {
  readState(entityId: string, signal: AbortSignal): Promise<HassState>;
  announce(message: string): void;
  now?: () => number;
}

export function registerDeviceMonitorJobs(
  jobs: DeviceMonitorJob[],
  scheduler: Pick<CronJobScheduler, "register">,
  dependencies: MonitorDependencies
): void {
  const now = dependencies.now ?? Date.now;
  for (const job of jobs) {
    if (!job.enabled) continue;
    let announcedEpisode: string | undefined;
    // Numeric readings change within an episode, so threshold jobs track how long
    // the conditions have held instead of relying on the state value and last_changed.
    const isThreshold = job.conditions.some(({ operator }) => operator === "greaterThan" || operator === "lessThan");
    let matchedSince: number | undefined;
    scheduler.register({
      id: `device-monitor:${job.id}`,
      expression: job.cron,
      timezone: job.timezone,
      run: async (signal) => {
        const state = await dependencies.readState(job.entityId, AbortSignal.any([
          signal, AbortSignal.timeout(10_000),
        ]));
        if (signal.aborted) return;
        if (state.entity_id !== job.entityId || ["unknown", "unavailable"].includes(state.state)) {
          matchedSince = undefined;
          return;
        }
        // undefined means there was no usable reading to compare.
        const results = job.conditions.map((condition): boolean | undefined => {
          const attribute = condition.field.slice("attributes.".length);
          const value: unknown = condition.field === "state"
            ? state.state
            : state.attributes && Object.prototype.hasOwnProperty.call(state.attributes, attribute)
              ? state.attributes[attribute]
              : undefined;
          // Missing attributes never satisfy a condition, including notEquals.
          if (value === undefined || value === null) return undefined;
          if (condition.operator === "greaterThan" || condition.operator === "lessThan") {
            const reading = parseReading(value);
            if (reading === undefined) return undefined;
            return condition.operator === "greaterThan" ? reading > condition.value : reading < condition.value;
          }
          return condition.operator === "equals" ? value === condition.value : value !== condition.value;
        });
        if (!results.every(result => result === true)) {
          matchedSince = undefined;
          // Only a real non-matching reading re-arms a threshold; a sensor dropout does not.
          if (isThreshold && results.includes(false)) announcedEpisode = undefined;
          return;
        }
        if (isThreshold && matchedSince === undefined) {
          // Neither state nor attributes have changed since last_updated, so the match is at least that old.
          const updatedAt = Date.parse(state.last_updated ?? "");
          matchedSince = Number.isFinite(updatedAt) ? Math.min(updatedAt, now()) : now();
        }
        if (job.minStateDurationSeconds > 0) {
          const changedAt = matchedSince ?? Date.parse(state.last_changed ?? "");
          if (!Number.isFinite(changedAt) || now() - changedAt < job.minStateDurationSeconds * 1000) return;
        }
        const episode = isThreshold ? "threshold" : `${state.state}:${state.last_changed ?? ""}`;
        if (job.announcementPolicy === "oncePerState" && announcedEpisode === episode) return;
        dependencies.announce(job.announcement);
        announcedEpisode = episode;
      },
    });
  }
}
