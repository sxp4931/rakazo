import * as z from "zod";
import { TimeZoneSchema } from "../account/preferences.js";
import { Id } from "../ids.js";

export const DeploymentSettingsSchema = z.object({
  ownerUserId: Id.nullable(),
  signupsEnabled: z.boolean(),
  signupAllowlist: z.array(z.string()),
  hasDeploymentModelCredential: z.boolean(),
  defaultProvider: z.string().nullable(),
  defaultModel: z.string().nullable(),
  computerHost: z.enum(["docker", "this-mac"]).nullable(),
  canChooseHostComputer: z.boolean(),
  sandboxProvider: z.string(),
});

export const ServerUpdateStepSchema = z.object({
  id: z.string().max(40),
  label: z.string().max(200),
  ok: z.boolean(),
  exitCode: z.number().int().nullable(),
  output: z.string().max(8_001),
});

/** How an update reaches new code: published images, a build on the server, or a git checkout. */
export const ServerUpdateStrategySchema = z.enum(["pull", "build", "checkout"]);

export const ServerUpdateRunSchema = z.object({
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  ok: z.boolean(),
  fromCommit: z.string().nullable(),
  toCommit: z.string().nullable(),
  fromTag: z.string().nullable(),
  toTag: z.string().nullable(),
  strategy: ServerUpdateStrategySchema.nullable(),
  repoUrl: z.string().max(400),
  branch: z.string().max(200),
  /**
   * `recreated` means the updater sidecar replaced the containers and no restart is owed.
   * `supervised` means the process exited and its supervisor is bringing it back.
   */
  restart: z.enum(["recreated", "supervised", "manual", "not-required"]),
  restartAdvice: z.string(),
  error: z.string().nullable(),
  steps: z.array(ServerUpdateStepSchema),
});
export type ServerUpdateRun = z.infer<typeof ServerUpdateRunSchema>;

export const ServerUpdateStatusSchema = z.object({
  available: z.boolean(),
  running: z.boolean(),
  currentTag: z.string().nullable(),
  previousTag: z.string().nullable(),
  revision: z.string().nullable(),
  lastRun: ServerUpdateRunSchema.nullable(),
});
export type ServerUpdateStatus = z.infer<typeof ServerUpdateStatusSchema>;

export const ServerUpdateCheckSchema = z.object({
  upToDate: z.boolean(),
  currentTag: z.string().nullable(),
  targetTag: z.string().nullable(),
  targetCommit: z.string().nullable(),
  reason: z.string(),
});
export type ServerUpdateCheck = z.infer<typeof ServerUpdateCheckSchema>;

export const ServerUpdateApplyResultSchema = z.object({
  started: z.literal(true),
});

/** A commit from the official upstream branch included in a reviewed source update. */
const SourceUpdateCommitSchema = z.object({
  commit: z.string().regex(/^[0-9a-f]{40}$/i),
  subject: z.string().max(300),
});

export const SourceUpdatePreviewSchema = z.object({
  status: z.enum(["unavailable", "dirty", "up-to-date", "available", "conflict", "running"]),
  reason: z.string().max(500).nullable(),
  currentCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/i)
    .nullable(),
  targetCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/i)
    .nullable(),
  branch: z.string().max(200).nullable(),
  forkCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/i)
    .optional(),
  changedPaths: z.array(z.string().max(500)).max(300),
  conflictingPaths: z.array(z.string().max(500)).max(300),
  commits: z.array(SourceUpdateCommitSchema).max(100),
  commitCount: z.number().int().nonnegative(),
  changedFiles: z.array(z.string().max(500)).max(300),
  fileCount: z.number().int().nonnegative(),
});
export type SourceUpdatePreview = z.infer<typeof SourceUpdatePreviewSchema>;

export const SourceUpdateRunSchema = z.object({
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  ok: z.boolean(),
  currentCommit: z.string().regex(/^[0-9a-f]{40}$/i),
  targetCommit: z.string().regex(/^[0-9a-f]{40}$/i),
  forkCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/i)
    .optional(),
  stage: z.string().max(80),
  error: z.string().max(500).nullable(),
  recovery: z.string().max(500).nullable(),
  trigger: z.enum(["manual", "scheduled"]).optional(),
  /** The merged revision, set once activating it begins. */
  mergeCommit: z
    .string()
    .regex(/^[0-9a-f]{40}$/i)
    .optional(),
  /** Files the model merged or repaired. */
  resolvedPaths: z.array(z.string().max(500)).max(100).optional(),
});
export type SourceUpdateRun = z.infer<typeof SourceUpdateRunSchema>;

/** A daily automatic update at a wall-clock time. */
export const SourceUpdateScheduleSchema = z.object({
  enabled: z.boolean(),
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  timeZone: TimeZoneSchema,
});
export type SourceUpdateSchedule = z.infer<typeof SourceUpdateScheduleSchema>;

export const SourceUpdateScheduledResultSchema = z.object({
  at: z.iso.datetime(),
  outcome: z.enum(["updated", "up-to-date", "blocked", "failed"]),
  reason: z.string().max(500).nullable(),
});
export type SourceUpdateScheduledResult = z.infer<typeof SourceUpdateScheduledResultSchema>;

/** What the official source added in the past seven days. */
export const SourceUpdateDigestSchema = z.object({
  generatedAt: z.iso.datetime(),
  headCommit: z.string().regex(/^[0-9a-f]{40}$/i),
  summary: z.string().max(4_000).nullable(),
  commitCount: z.number().int().nonnegative(),
  /** How many of those commits are not installed yet. */
  pendingCount: z.number().int().nonnegative(),
  commits: z
    .array(
      SourceUpdateCommitSchema.extend({
        date: z.string().max(40),
        installed: z.boolean(),
      }),
    )
    .max(100),
});
export type SourceUpdateDigest = z.infer<typeof SourceUpdateDigestSchema>;

export const SourceUpdateStateSchema = z.object({
  running: z.boolean(),
  lastRun: SourceUpdateRunSchema.nullable(),
  schedule: SourceUpdateScheduleSchema.optional(),
  nextRunAt: z.iso.datetime().nullable().optional(),
  lastScheduled: SourceUpdateScheduledResultSchema.nullable().optional(),
  digest: SourceUpdateDigestSchema.nullable().optional(),
});
export type SourceUpdateState = z.infer<typeof SourceUpdateStateSchema>;
