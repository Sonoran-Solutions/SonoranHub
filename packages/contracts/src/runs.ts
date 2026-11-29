import { z } from 'zod';

import { projectIdSchema } from './projects.js';
import { ticketIdSchema } from './tickets.js';

export const AGENT_RUNS_SNAPSHOT_MAX_ITEMS = 100;
export const RUNS_LIST_MAX_LIMIT = 500;
export const RUNS_LIST_DEFAULT_LIMIT = 100;

const noNulBytes = (value: string) => !value.includes('\u0000');

const boundedString = (max: number) =>
  z.string().trim().min(1).max(max).refine(noNulBytes, 'must not contain NUL bytes');
const timestampSchema = z.string().datetime({ offset: true });
const int32 = z.number().int().finite().min(-2_147_483_648).max(2_147_483_647);
const nonNegativeInt32 = z.number().int().finite().min(0).max(2_147_483_647);

const machineIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'machine ID contains unsupported characters');

export const runIdSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/, 'run ID contains unsupported characters');

const projectHintSchema = boundedString(128).refine(
  (value) => !value.includes('/') && !value.includes('\\') && value !== '.' && value !== '..',
  'projectHint must not contain path separators',
);

const ticketKeySchema = z.string().regex(/^[A-Z][A-Z0-9]{1,9}-\d+$/, 'ticketKey is invalid');

const prUrlSchema = z
  .string()
  .url()
  .max(512)
  .refine(noNulBytes, 'must not contain NUL bytes')
  .refine((value) => {
    try {
      const rawPath = value.replace(/^https?:\/\/[^/?#]*/i, '').split(/[?#]/, 1)[0] ?? '';
      if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPath)) return false;
      const parsed = new URL(value);
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        Boolean(parsed.hostname) &&
        parsed.username === '' &&
        parsed.password === '' &&
        parsed.search === '' &&
        parsed.hash === '' &&
        parsed.pathname !== '/' &&
        !parsed.pathname.includes('..') &&
        !parsed.pathname.toLowerCase().includes('%00')
      );
    } catch {
      return false;
    }
  }, 'prUrl must be a clean http or https URL without credentials, query, or fragment');

export const runStatusSchema = z.enum([
  'queued',
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'stopped',
  'stale',
]);
export type RunStatus = z.infer<typeof runStatusSchema>;

export const runSlotModeSchema = z.enum(['none', 'shared', 'exclusive']);
export type RunSlotMode = z.infer<typeof runSlotModeSchema>;

export const runStaleReasonSchema = z.enum(['machine_offline', 'machine_stale']);
export type RunStaleReason = z.infer<typeof runStaleReasonSchema>;

export const machineHeavySlotsSchema = z
  .object({
    totalSlots: z.number().int().min(0).max(64),
    usedSlots: z.number().int().min(0).max(64),
    exclusiveActive: z.boolean(),
    exclusiveWaiting: z.boolean(),
    capturedAt: timestampSchema,
  })
  .strict()
  .superRefine((slots, context) => {
    if (slots.usedSlots > slots.totalSlots) {
      context.addIssue({
        code: 'custom',
        path: ['usedSlots'],
        message: 'usedSlots exceeds totalSlots',
      });
    }
  });
export type MachineHeavySlots = z.infer<typeof machineHeavySlotsSchema>;

export const agentRunSnapshotItemSchema = z
  .object({
    runId: runIdSchema,
    runner: boundedString(64),
    kind: boundedString(64),
    label: boundedString(200),
    projectHint: projectHintSchema.optional(),
    ticketKey: ticketKeySchema.optional(),
    prUrl: prUrlSchema.optional(),
    model: boundedString(128).optional(),
    slotMode: runSlotModeSchema,
    status: runStatusSchema,
    startedAt: timestampSchema.optional(),
    updatedAt: timestampSchema,
    endedAt: timestampSchema.optional(),
    durationMs: nonNegativeInt32.optional(),
    exitCode: int32.optional(),
    exitReason: boundedString(200).optional(),
    parentRunId: runIdSchema.optional(),
  })
  .strict();
export type AgentRunSnapshotItem = z.infer<typeof agentRunSnapshotItemSchema>;

const runMachineStatusSchema = z.enum(['ONLINE', 'STALE', 'OFFLINE']);

export const machineRunRecordSchema = z
  .object({
    id: boundedString(1024),
    runId: runIdSchema,
    machineId: machineIdSchema,
    machineName: boundedString(100),
    machineStatus: runMachineStatusSchema,
    runner: boundedString(64),
    kind: boundedString(64),
    label: boundedString(200),
    projectId: projectIdSchema.nullable().optional(),
    projectHint: projectHintSchema.optional(),
    ticketId: ticketIdSchema.nullable().optional(),
    ticketKey: ticketKeySchema.optional(),
    prUrl: prUrlSchema.optional(),
    model: boundedString(128).optional(),
    slotMode: runSlotModeSchema,
    status: runStatusSchema,
    staleReason: runStaleReasonSchema.nullable().optional(),
    startedAt: timestampSchema.optional(),
    updatedAt: timestampSchema,
    endedAt: timestampSchema.optional(),
    durationMs: nonNegativeInt32.optional(),
    exitCode: int32.optional(),
    exitReason: boundedString(200).optional(),
    parentRunId: runIdSchema.optional(),
  })
  .strict();
export type MachineRunRecord = z.infer<typeof machineRunRecordSchema>;

export const runsMachineSummarySchema = z
  .object({
    id: machineIdSchema,
    name: boundedString(100),
    status: runMachineStatusSchema,
    lastSeenAt: timestampSchema,
    heavySlots: machineHeavySlotsSchema.nullable(),
  })
  .strict();
export type RunsMachineSummary = z.infer<typeof runsMachineSummarySchema>;

export const runsResponseSchema = z
  .object({
    generatedAt: timestampSchema,
    runs: z.array(machineRunRecordSchema),
    machines: z.array(runsMachineSummarySchema),
  })
  .strict();
export type RunsResponse = z.infer<typeof runsResponseSchema>;

export const runsQuerySchema = z
  .object({
    machineId: machineIdSchema.optional(),
    projectId: projectIdSchema.optional(),
    ticketId: ticketIdSchema.optional(),
    status: runStatusSchema.optional(),
    runner: boundedString(64).optional(),
    limit: z
      .string()
      .regex(/^\d+$/)
      .transform((value) => Number(value))
      .refine((value) => Number.isInteger(value) && value >= 1 && value <= RUNS_LIST_MAX_LIMIT, {
        message: `limit must be between 1 and ${RUNS_LIST_MAX_LIMIT}`,
      })
      .optional(),
  })
  .strict();
export type RunsQuery = z.infer<typeof runsQuerySchema>;
