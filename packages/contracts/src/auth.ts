import { z } from 'zod';

export const authTimestampSchema = z.string().datetime({ offset: true });

export const loginInputSchema = z
  .object({
    username: z.string().trim().min(1, 'username is required').max(64),
    password: z.string().min(1, 'password is required').max(1024),
  })
  .strict();

export const changePasswordInputSchema = z
  .object({
    currentPassword: z.string().min(1, 'current password is required').max(1024),
    newPassword: z.string().min(12, 'new password must be at least 12 characters').max(1024),
  })
  .strict();

export const authSessionResponseSchema = z
  .object({
    authenticated: z.boolean(),
    configured: z.boolean(),
    username: z.string().min(1).optional(),
    sessionId: z.string().uuid().optional(),
    expiresAt: authTimestampSchema.optional(),
  })
  .strict();

export const activeSessionSummarySchema = z
  .object({
    id: z.string().uuid(),
    userAgent: z.string().nullable(),
    createdAt: authTimestampSchema,
    lastSeenAt: authTimestampSchema,
    expiresAt: authTimestampSchema,
    current: z.boolean(),
  })
  .strict();

export const activeSessionsResponseSchema = z
  .object({
    sessions: z.array(activeSessionSummarySchema),
  })
  .strict();

export type LoginInput = z.infer<typeof loginInputSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordInputSchema>;
export type AuthSessionResponse = z.infer<typeof authSessionResponseSchema>;
export type ActiveSessionSummary = z.infer<typeof activeSessionSummarySchema>;
export type ActiveSessionsResponse = z.infer<typeof activeSessionsResponseSchema>;
