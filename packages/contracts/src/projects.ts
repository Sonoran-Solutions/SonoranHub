import { z } from 'zod';

export const projectIdSchema = z
  .string()
  .min(2, 'project ID must be at least 2 characters')
  .max(64, 'project ID must be 64 characters or fewer')
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    'project ID must use lowercase alphanumeric characters separated by single hyphens',
  );

export const projectOwnerSchema = z
  .string()
  .min(1, 'owner must not be empty')
  .max(39, 'owner must be 39 characters or fewer')
  .regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/, 'owner must be a valid GitHub account name');

export const projectRepoNameSchema = z
  .string()
  .min(1, 'repository name must not be empty')
  .max(100, 'repository name must be 100 characters or fewer')
  .regex(/^[a-zA-Z0-9_.-]+$/, 'repository name contains unsupported characters');

export const projectDisplayNameSchema = z
  .string()
  .min(1, 'project name must not be empty')
  .max(100, 'project name must be 100 characters or fewer');

export const projectDescriptionSchema = z
  .string()
  .max(500, 'project description must be 500 characters or fewer');

export const attentionLabelSchema = z
  .string()
  .min(1, 'attention label must not be empty')
  .max(50, 'attention label must be 50 characters or fewer');

export const projectRepositoryConfigSchema = z
  .object({
    owner: projectOwnerSchema,
    name: projectRepoNameSchema,
    primary: z.boolean().default(false),
  })
  .strict();

export const projectStatusSchema = z.enum(['idea', 'planned', 'active', 'shipped', 'archived']);
export const projectKeyPrefixSchema = z.string().regex(/^[A-Z][A-Z0-9]{1,9}$/);

const projectRepositoriesSchema = z
  .array(projectRepositoryConfigSchema)
  .max(10, 'maximum 10 repositories allowed per project')
  .superRefine((repositories, ctx) => {
    if (repositories.length > 0 && repositories.filter((repo) => repo.primary).length !== 1) {
      ctx.addIssue({
        code: 'custom',
        message: 'project must specify exactly one primary repository',
      });
    }

    const seen = new Set<string>();
    for (const [index, repo] of repositories.entries()) {
      const key = `${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `duplicate repository ${repo.owner}/${repo.name}`,
          path: [index],
        });
      }
      seen.add(key);
    }
  });

const projectFields = {
  name: projectDisplayNameSchema,
  description: projectDescriptionSchema,
  attentionLabels: z.array(attentionLabelSchema).max(20),
  repositories: projectRepositoriesSchema,
};

export const projectConfigSchema = z.strictObject({
  ...projectFields,
  id: projectIdSchema,
  description: projectDescriptionSchema.optional(),
  attentionLabels: projectFields.attentionLabels.default([]),
});

const editableProjectSchema = z.strictObject({
  ...projectFields,
  description: projectDescriptionSchema.nullish(),
  status: projectStatusSchema,
  keyPrefix: projectKeyPrefixSchema.nullish(),
  sortOrder: z.int32(),
  externalSource: z.string().trim().min(1).max(100).nullish(),
  externalId: z.string().trim().min(1).max(255).nullish(),
  externalUrl: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .nullish(),
});

export const createProjectInputSchema = editableProjectSchema.extend({
  id: projectIdSchema,
  status: projectStatusSchema.default('active'),
  sortOrder: editableProjectSchema.shape.sortOrder.default(0),
  attentionLabels: projectFields.attentionLabels.default([]),
  repositories: projectRepositoriesSchema.default([]),
});

export const updateProjectInputSchema = editableProjectSchema.partial();

export const projectsConfigFileSchema = z
  .object({
    version: z.literal(1),
    projects: z.array(projectConfigSchema).max(50, 'maximum 50 projects allowed'),
  })
  .strict()
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    for (let index = 0; index < data.projects.length; index += 1) {
      const project = data.projects[index]!;
      if (seen.has(project.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate project ID ${project.id}`,
          path: ['projects', index, 'id'],
        });
      }
      seen.add(project.id);
    }
  });

export const ciStateSchema = z.enum(['success', 'failure', 'pending', 'neutral', 'unknown']);
export const githubFreshnessSchema = z.enum(['fresh', 'stale', 'unavailable', 'partial']);

export const githubRepositorySnapshotSchema = z
  .object({
    owner: z.string(),
    name: z.string(),
    id: z.number().int().optional(),
    defaultBranch: z.string(),
    isPrivate: z.boolean(),
    isArchived: z.boolean(),
    description: z.string().nullable(),
    primaryLanguage: z.string().nullable(),
    updatedAt: z.string(),
    pushedAt: z.string().nullable(),
    url: z.string().url(),
  })
  .strict();

export const githubPullRequestSummarySchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string().max(300),
    author: z.string().nullable().optional(),
    draft: z.boolean(),
    updatedAt: z.string(),
    url: z.string().url(),
    ciState: ciStateSchema,
  })
  .strict();

export const githubIssueSummarySchema = z
  .object({
    number: z.number().int().positive(),
    title: z.string().max(300),
    author: z.string().nullable().optional(),
    labels: z.array(z.string()),
    updatedAt: z.string(),
    url: z.string().url(),
    isAttention: z.boolean(),
  })
  .strict();

export const githubCiSummarySchema = z
  .object({
    status: ciStateSchema,
    conclusion: z.string().nullable().optional(),
    runUrl: z.string().url().nullable().optional(),
    workflowName: z.string().nullable().optional(),
    updatedAt: z.string().nullable().optional(),
  })
  .strict();

export const gitHubSourceHealthSchema = z
  .object({
    configured: z.boolean(),
    available: z.boolean(),
    lastSuccessfulRefresh: z.string().optional(),
    lastError: z
      .object({
        code: z.string(),
        message: z.string(),
      })
      .optional(),
    rateLimit: z
      .object({
        remaining: z.number().int().nonnegative(),
        limit: z.number().int().nonnegative(),
        resetAt: z.string(),
      })
      .nullable()
      .optional(),
  })
  .strict();

export const projectAttentionSummarySchema = z
  .object({
    failingCi: z.number().int().nonnegative().nullable(),
    openPullRequests: z.number().int().nonnegative().nullable(),
    attentionIssues: z.number().int().nonnegative().nullable(),
    attentionIssuesHasMore: z.boolean().default(false),
  })
  .strict();

export const projectRepositorySummarySchema = z
  .object({
    owner: z.string(),
    name: z.string(),
    primary: z.boolean(),
    snapshot: githubRepositorySnapshotSchema.nullable().optional(),
    ciState: ciStateSchema,
    latestCi: githubCiSummarySchema.nullable().optional(),
    openPrCount: z.number().int().nonnegative().nullable(),
    openPrHasMore: z.boolean().default(false),
    openIssueCount: z.number().int().nonnegative().nullable(),
    openIssueHasMore: z.boolean().default(false),
    attentionIssueCount: z.number().int().nonnegative().nullable(),
    attentionIssueHasMore: z.boolean().default(false),
    freshness: githubFreshnessSchema,
    error: z
      .object({
        code: z.string(),
        message: z.string(),
      })
      .nullable()
      .optional(),
  })
  .strict();

const countSchema = z.number().int().nonnegative().default(0);

export const projectTicketCountsSchema = z.strictObject({
  total: countSchema,
  backlog: countSchema,
  ready: countSchema,
  inProgress: countSchema,
  review: countSchema,
  done: countSchema,
  blocked: countSchema,
});

export const projectsQuerySchema = z.strictObject({
  includeArchived: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

export const projectSummarySchema = z
  .object({
    id: projectIdSchema,
    name: projectDisplayNameSchema,
    description: z.string().nullable().optional(),
    status: projectStatusSchema.default('active'),
    keyPrefix: projectKeyPrefixSchema.nullable().default(null),
    sortOrder: editableProjectSchema.shape.sortOrder.default(0),
    externalSource: z.string().optional(),
    externalId: z.string().optional(),
    externalUrl: z.string().optional(),
    ticketCounts: projectTicketCountsSchema.prefault({}),
    createdAt: z.iso.datetime().optional(),
    updatedAt: z.iso.datetime().optional(),
    configured: z.boolean(),
    repositories: z.array(projectRepositorySummarySchema),
    primaryRepository: projectRepositorySummarySchema.nullable().optional(),
    attention: projectAttentionSummarySchema,
    freshness: githubFreshnessSchema,
    lastFetchedAt: z.string().nullable().optional(),
  })
  .strict();

export const projectDetailSchema = projectSummarySchema
  .extend({
    attentionLabels: z.array(z.string()),
    openPullRequests: z.array(githubPullRequestSummarySchema),
    attentionIssues: z.array(githubIssueSummarySchema),
    latestCi: githubCiSummarySchema.nullable().optional(),
  })
  .strict();

export const projectsResponseSchema = z
  .object({
    projects: z.array(projectSummarySchema),
    sourceHealth: gitHubSourceHealthSchema,
    generatedAt: z.string(),
  })
  .strict();

export const projectDetailResponseSchema = z
  .object({
    project: projectDetailSchema,
    sourceHealth: gitHubSourceHealthSchema,
    generatedAt: z.string(),
  })
  .strict();

export const gitHubWebhookEnvelopeSchema = z
  .object({
    repository: z
      .object({
        id: z.number().int().optional(),
        name: z.string().optional(),
        full_name: z.string().optional(),
        owner: z
          .object({
            login: z.string().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    action: z.string().optional(),
  })
  .passthrough();

export const gitHubWebhookDeliveryOutcomeSchema = z.enum(['accepted', 'ignored']);

export const gitHubWebhookDeliveryRecordSchema = z
  .object({
    deliveryId: z.string().min(1).max(128),
    eventName: z.string().min(1).max(64),
    repositoryOwner: z.string().nullable().optional(),
    repositoryName: z.string().nullable().optional(),
    outcome: gitHubWebhookDeliveryOutcomeSchema,
    receivedAt: z.string(),
    processedAt: z.string().nullable().optional(),
  })
  .strict();

export const gitHubWebhookHealthSchema = z
  .object({
    configured: z.boolean(),
    lastReceivedAt: z.string().optional(),
    lastAcceptedAt: z.string().optional(),
    lastEventName: z.string().optional(),
    lastRepository: z.string().optional(),
    lastErrorCode: z.string().optional(),
  })
  .strict();

export type AttentionLabel = z.infer<typeof attentionLabelSchema>;
export type ProjectStatus = z.infer<typeof projectStatusSchema>;
export type ProjectTicketCounts = z.infer<typeof projectTicketCountsSchema>;
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectInputSchema>;
export type ProjectId = z.infer<typeof projectIdSchema>;
export type ProjectRepositoryConfig = z.infer<typeof projectRepositoryConfigSchema>;
export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export type ProjectsConfigFile = z.infer<typeof projectsConfigFileSchema>;
export type CiState = z.infer<typeof ciStateSchema>;
export type GitHubFreshness = z.infer<typeof githubFreshnessSchema>;
export type GitHubRepositorySnapshot = z.infer<typeof githubRepositorySnapshotSchema>;
export type GitHubPullRequestSummary = z.infer<typeof githubPullRequestSummarySchema>;
export type GitHubIssueSummary = z.infer<typeof githubIssueSummarySchema>;
export type GitHubCiSummary = z.infer<typeof githubCiSummarySchema>;
export type GitHubSourceHealth = z.infer<typeof gitHubSourceHealthSchema>;
export type ProjectAttentionSummary = z.infer<typeof projectAttentionSummarySchema>;
export type ProjectRepositorySummary = z.infer<typeof projectRepositorySummarySchema>;
export type ProjectSummary = z.infer<typeof projectSummarySchema>;
export type ProjectDetail = z.infer<typeof projectDetailSchema>;
export type ProjectsResponse = z.infer<typeof projectsResponseSchema>;
export type ProjectDetailResponse = z.infer<typeof projectDetailResponseSchema>;
export type GitHubWebhookEnvelope = z.infer<typeof gitHubWebhookEnvelopeSchema>;
export type GitHubWebhookDeliveryOutcome = z.infer<typeof gitHubWebhookDeliveryOutcomeSchema>;
export type GitHubWebhookDeliveryRecord = z.infer<typeof gitHubWebhookDeliveryRecordSchema>;
export type GitHubWebhookHealth = z.infer<typeof gitHubWebhookHealthSchema>;
