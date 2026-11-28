import type { Pool, PoolClient } from 'pg';

import type {
  CreateProjectInput,
  GitHubFreshness,
  ProjectAttentionSummary,
  ProjectConfig,
  ProjectRepositoryConfig,
  ProjectStatus,
  UpdateProjectInput,
} from '@sonoran-hub/contracts';
import type { NormalizedRepositoryResult } from '@sonoran-hub/github';

import { inTransaction, isPostgresError } from './postgres.js';
import { ResourceError } from './resourceErrors.js';
import {
  deriveProjectKeyPrefix,
  InMemoryTicketStore,
  nextTicketNumberAfterKey,
} from './ticketStore.js';

export interface PersistedProject {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly attentionLabels: readonly string[];
  readonly configured: boolean;
  readonly repositories: readonly ProjectRepositoryConfig[];
  readonly status: ProjectStatus;
  readonly keyPrefix: string | null;
  readonly sortOrder: number;
  readonly externalSource?: string;
  readonly externalId?: string;
  readonly externalUrl?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersistedGitHubSnapshot {
  readonly id: string;
  readonly projectId: string;
  readonly collectedAt: string;
  readonly freshness: GitHubFreshness;
  readonly data: {
    readonly repositories: readonly NormalizedRepositoryResult[];
    readonly attention: ProjectAttentionSummary;
  };
  readonly error?: { readonly code: string; readonly message: string } | null;
  readonly createdAt: string;
}

export interface ProjectStore {
  seedProjectsIfMissing(configuredProjects: readonly ProjectConfig[]): Promise<void>;
  getProject(projectId: string): Promise<PersistedProject | null>;
  listProjects(options?: { configuredOnly?: boolean }): Promise<readonly PersistedProject[]>;
  createProject(input: CreateProjectInput): Promise<PersistedProject>;
  updateProject(projectId: string, input: UpdateProjectInput): Promise<PersistedProject | null>;
  deleteProject(projectId: string): Promise<boolean>;
  saveGitHubSnapshot(snapshot: PersistedGitHubSnapshot): Promise<void>;
  getLatestGitHubSnapshot(projectId: string): Promise<PersistedGitHubSnapshot | null>;
}

function seededProject(config: ProjectConfig): CreateProjectInput {
  return {
    ...config,
    status: 'active',
    keyPrefix: deriveProjectKeyPrefix(config.id),
    sortOrder: 0,
  };
}

function projectConflict(error?: unknown): never {
  if (error === undefined || isPostgresError(error, '23505', 'projects_external_unique_idx')) {
    throw new ResourceError(
      409,
      'project_external_conflict',
      'Project external reference already exists',
    );
  }
  if (isPostgresError(error, '23505', 'projects_pkey')) {
    throw new ResourceError(409, 'project_conflict', 'Project ID already exists');
  }
  throw error;
}

export class InMemoryProjectStore implements ProjectStore {
  private projects = new Map<string, PersistedProject>();
  private readonly excludedSeeds = new Set<string>();
  private readonly snapshots = new Map<string, PersistedGitHubSnapshot[]>();
  private nextTicketNumbers = new Map<string, number>();
  private revision = 0;
  private importQueue = Promise.resolve();
  readonly ticketStore = new InMemoryTicketStore(this);

  async seedProjectsIfMissing(configuredProjects: readonly ProjectConfig[]): Promise<void> {
    for (const config of configuredProjects) {
      if (!this.projects.has(config.id) && !this.excludedSeeds.has(config.id)) {
        await this.createProject(seededProject(config));
      }
    }
  }

  async getProject(projectId: string): Promise<PersistedProject | null> {
    return this.projects.get(projectId) ?? null;
  }

  async listProjects(
    options: { configuredOnly?: boolean } = {},
  ): Promise<readonly PersistedProject[]> {
    return [...this.projects.values()]
      .filter((project) => options.configuredOnly === false || project.configured)
      .sort(
        (a, b) =>
          a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
      );
  }

  async createProject(input: CreateProjectInput): Promise<PersistedProject> {
    if (this.projects.has(input.id)) {
      throw new ResourceError(409, 'project_conflict', 'Project ID already exists');
    }
    this.checkExternalReference(input.id, input.externalSource, input.externalId);
    const now = new Date().toISOString();
    const project = {
      ...input,
      description: input.description ?? null,
      keyPrefix: input.keyPrefix ?? null,
      externalSource: input.externalSource ?? undefined,
      externalId: input.externalId ?? undefined,
      externalUrl: input.externalUrl ?? undefined,
      configured: true,
      createdAt: now,
      updatedAt: now,
    };
    this.projects.set(project.id, project);
    this.recordMutation();
    return project;
  }

  async updateProject(
    projectId: string,
    input: UpdateProjectInput,
  ): Promise<PersistedProject | null> {
    const existing = this.projects.get(projectId);
    if (!existing) return null;

    const updated = {
      ...existing,
      ...input,
      externalSource:
        input.externalSource === undefined
          ? existing.externalSource
          : (input.externalSource ?? undefined),
      externalId:
        input.externalId === undefined ? existing.externalId : (input.externalId ?? undefined),
      externalUrl:
        input.externalUrl === undefined ? existing.externalUrl : (input.externalUrl ?? undefined),
      updatedAt: new Date().toISOString(),
    };
    this.checkExternalReference(projectId, updated.externalSource, updated.externalId);
    this.projects.set(projectId, updated);
    this.recordMutation();
    return updated;
  }

  async deleteProject(projectId: string): Promise<boolean> {
    if (!this.projects.delete(projectId)) return false;
    this.excludedSeeds.add(projectId);
    this.snapshots.delete(projectId);
    this.nextTicketNumbers.delete(projectId);
    this.ticketStore.deleteProjectTickets(projectId);
    this.recordMutation();
    return true;
  }

  hasProject(projectId: string): boolean {
    return this.projects.has(projectId);
  }

  allocateTicketKey(
    projectId: string,
    isKeyTaken: (key: string) => boolean,
    preferredKey?: string,
  ): string | null {
    const project = this.projects.get(projectId);
    if (!project) return null;

    const prefix = project.keyPrefix ?? deriveProjectKeyPrefix(projectId);
    let number = this.nextTicketNumbers.get(projectId) ?? 1;
    let key = preferredKey;
    if (!key) {
      while (number < 2_147_483_647 && isKeyTaken(`${prefix}-${number}`)) number += 1;
      key = `${prefix}-${number}`;
    }
    this.nextTicketNumbers.set(projectId, nextTicketNumberAfterKey(prefix, number, key));
    if (project.keyPrefix === null) this.projects.set(projectId, { ...project, keyPrefix: prefix });
    this.recordMutation();
    return key;
  }

  recordMutation(): void {
    this.revision += 1;
  }

  runImport<T>(operation: (staged: InMemoryProjectStore) => Promise<T>): Promise<T> {
    const result = this.importQueue.then(async () => {
      const revision = this.revision;
      const staged = new InMemoryProjectStore();
      staged.projects = new Map(this.projects);
      staged.nextTicketNumbers = new Map(this.nextTicketNumbers);
      staged.ticketStore.copyDataFrom(this.ticketStore);
      const imported = await operation(staged);
      if (revision !== this.revision) {
        throw new ResourceError(
          409,
          'import_conflict',
          'Project or ticket data changed during import',
        );
      }
      this.ticketStore.copyDataFrom(staged.ticketStore);
      this.projects = staged.projects;
      this.nextTicketNumbers = staged.nextTicketNumbers;
      this.recordMutation();
      return imported;
    });
    this.importQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async findLinearImportProject(
    projectId: string | undefined,
    externalId: string,
  ): Promise<PersistedProject | null> {
    if (projectId) return this.getProject(projectId);
    return (
      [...this.projects.values()].find(
        (project) => project.externalSource === 'linear' && project.externalId === externalId,
      ) ?? null
    );
  }

  private checkExternalReference(
    id: string,
    source?: string | null,
    externalId?: string | null,
  ): void {
    if (source == null || externalId == null) return;
    for (const project of this.projects.values()) {
      if (
        project.id !== id &&
        project.externalSource === source &&
        project.externalId === externalId
      ) {
        projectConflict();
      }
    }
  }

  async saveGitHubSnapshot(snapshot: PersistedGitHubSnapshot): Promise<void> {
    if (!this.projects.has(snapshot.projectId)) return;
    const list = this.snapshots.get(snapshot.projectId) ?? [];
    list.unshift(snapshot);
    // Keep bounded history in memory
    if (list.length > 50) {
      list.length = 50;
    }
    this.snapshots.set(snapshot.projectId, list);
  }

  async getLatestGitHubSnapshot(projectId: string): Promise<PersistedGitHubSnapshot | null> {
    const list = this.snapshots.get(projectId);
    return list?.[0] ?? null;
  }
}

interface ProjectRow {
  id: string;
  name: string;
  description: string | null;
  attention_labels: string[];
  configured: boolean;
  status: ProjectStatus;
  key_prefix: string | null;
  sort_order: number;
  external_source: string | null;
  external_id: string | null;
  external_url: string | null;
  created_at: Date;
  updated_at: Date;
  repositories: ProjectRepositoryConfig[];
}

const projectSelect = `
  SELECT projects.*, COALESCE((
    SELECT jsonb_agg(jsonb_build_object('owner', owner, 'name', name, 'primary', is_primary)
                     ORDER BY is_primary DESC, name ASC, owner ASC)
    FROM project_repositories WHERE project_id = projects.id
  ), '[]'::jsonb) AS repositories
  FROM projects`;

function readProject(row: ProjectRow): PersistedProject {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    attentionLabels: row.attention_labels,
    configured: row.configured,
    repositories: row.repositories,
    status: row.status,
    keyPrefix: row.key_prefix,
    sortOrder: row.sort_order,
    externalSource: row.external_source ?? undefined,
    externalId: row.external_id ?? undefined,
    externalUrl: row.external_url ?? undefined,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function projectValues(
  project: Pick<PersistedProject, 'id' | 'name' | 'attentionLabels' | 'status' | 'sortOrder'> &
    Pick<
      CreateProjectInput,
      'description' | 'keyPrefix' | 'externalSource' | 'externalId' | 'externalUrl'
    >,
): unknown[] {
  return [
    project.id,
    project.name,
    project.description ?? null,
    JSON.stringify(project.attentionLabels),
    project.status,
    project.keyPrefix ?? null,
    project.sortOrder,
    project.externalSource ?? null,
    project.externalId ?? null,
    project.externalUrl ?? null,
  ];
}

async function insertRepositories(
  client: PoolClient,
  projectId: string,
  repositories: readonly ProjectRepositoryConfig[],
): Promise<void> {
  for (const repo of repositories) {
    await client.query(
      'INSERT INTO project_repositories (project_id, owner, name, is_primary) VALUES ($1, $2, $3, $4)',
      [projectId, repo.owner, repo.name, repo.primary],
    );
  }
}

async function lockProjectSeed(client: PoolClient, projectId: string): Promise<void> {
  // Seeding and explicit deletion must agree even when different API instances race.
  await client.query('SELECT pg_advisory_xact_lock(708, hashtext($1))', [projectId]);
}

export class PostgresProjectStore implements ProjectStore {
  constructor(
    private readonly pool: Pool,
    private readonly transactionClient?: PoolClient,
    private readonly lockImportMatches = false,
  ) {}

  async seedProjectsIfMissing(configuredProjects: readonly ProjectConfig[]): Promise<void> {
    for (const config of configuredProjects) {
      await inTransaction(this.pool, async (client) => {
        await lockProjectSeed(client, config.id);
        const result = await client.query(
          `INSERT INTO projects (id, name, description, attention_labels, status, key_prefix, sort_order,
                                  external_source, external_id, external_url)
           SELECT $1, $2, $3, $4::jsonb, $5, $6, $7::integer, $8, $9, $10
           WHERE NOT EXISTS (SELECT FROM project_seed_exclusions WHERE id = $1)
           ON CONFLICT (id) DO NOTHING`,
          projectValues(seededProject(config)),
        );
        if (result.rowCount) await insertRepositories(client, config.id, config.repositories);
      });
    }
  }

  async getProject(projectId: string): Promise<PersistedProject | null> {
    return this.readProject(this.transactionClient ?? this.pool, projectId);
  }

  async findLinearImportProject(
    projectId: string | undefined,
    externalId: string,
  ): Promise<PersistedProject | null> {
    const db = this.transactionClient ?? this.pool;
    const selector = projectId ? 'id = $1' : "external_source = 'linear' AND external_id = $1";
    const {
      rows: [row],
    } = await db.query<ProjectRow>(
      `${projectSelect} WHERE ${selector} ${this.lockImportMatches ? 'FOR NO KEY UPDATE' : ''}`,
      [projectId ?? externalId],
    );
    return row ? readProject(row) : null;
  }

  private async readProject(
    db: Pool | PoolClient,
    projectId: string,
  ): Promise<PersistedProject | null> {
    const result = await db.query<ProjectRow>(`${projectSelect} WHERE id = $1`, [projectId]);
    return result.rows[0] ? readProject(result.rows[0]) : null;
  }

  async listProjects(
    options: { configuredOnly?: boolean } = {},
  ): Promise<readonly PersistedProject[]> {
    const result = await (this.transactionClient ?? this.pool).query<ProjectRow>(
      `${projectSelect} WHERE (NOT $1::boolean OR configured) ORDER BY sort_order, name, id`,
      [options.configuredOnly !== false],
    );
    return result.rows.map(readProject);
  }

  async createProject(input: CreateProjectInput): Promise<PersistedProject> {
    try {
      const create = async (client: PoolClient) => {
        await client.query(
          `INSERT INTO projects (id, name, description, attention_labels, status, key_prefix, sort_order,
                                  external_source, external_id, external_url)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10)`,
          projectValues(input),
        );
        await insertRepositories(client, input.id, input.repositories);
        return (await this.readProject(client, input.id))!;
      };
      return await (this.transactionClient
        ? create(this.transactionClient)
        : inTransaction(this.pool, create));
    } catch (error) {
      projectConflict(error);
    }
  }

  async updateProject(
    projectId: string,
    input: UpdateProjectInput,
  ): Promise<PersistedProject | null> {
    try {
      return await inTransaction(this.pool, async (client) => {
        const locked = await client.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [
          projectId,
        ]);
        if (!locked.rowCount) return null;

        const existing = (await this.readProject(client, projectId))!;
        await client.query(
          `UPDATE projects SET name = $2, description = $3, attention_labels = $4::jsonb,
             status = $5, key_prefix = $6, sort_order = $7, external_source = $8, external_id = $9,
             external_url = $10, updated_at = now()
           WHERE id = $1`,
          projectValues({ ...existing, ...input }),
        );
        if (input.repositories !== undefined) {
          await client.query('DELETE FROM project_repositories WHERE project_id = $1', [projectId]);
          await insertRepositories(client, projectId, input.repositories);
        }
        return this.readProject(client, projectId);
      });
    } catch (error) {
      projectConflict(error);
    }
  }

  async deleteProject(projectId: string): Promise<boolean> {
    return inTransaction(this.pool, async (client) => {
      await lockProjectSeed(client, projectId);
      const result = await client.query('DELETE FROM projects WHERE id = $1', [projectId]);
      if (!result.rowCount) return false;
      await client.query(
        'INSERT INTO project_seed_exclusions (id) VALUES ($1) ON CONFLICT DO NOTHING',
        [projectId],
      );
      return true;
    });
  }

  async saveGitHubSnapshot(snapshot: PersistedGitHubSnapshot): Promise<void> {
    await this.pool.query(
      `INSERT INTO project_github_snapshots (id, project_id, collected_at, freshness, data, error)
       SELECT $1, id, $3, $4, $5::jsonb, $6::jsonb
       FROM projects WHERE id = $2 FOR KEY SHARE`,
      [
        snapshot.id,
        snapshot.projectId,
        snapshot.collectedAt,
        snapshot.freshness,
        JSON.stringify(snapshot.data),
        snapshot.error ? JSON.stringify(snapshot.error) : null,
      ],
    );
  }

  async getLatestGitHubSnapshot(projectId: string): Promise<PersistedGitHubSnapshot | null> {
    const result = await this.pool.query(
      `SELECT id, project_id, collected_at, freshness, data, error, created_at
       FROM project_github_snapshots
       WHERE project_id = $1
       ORDER BY collected_at DESC, created_at DESC, id DESC
       LIMIT 1`,
      [projectId],
    );

    if (result.rowCount === 0) {
      return null;
    }

    const row = result.rows[0];
    return {
      id: row.id,
      projectId: row.project_id,
      collectedAt: row.collected_at.toISOString(),
      freshness: row.freshness,
      data: row.data,
      error: row.error ?? null,
      createdAt: row.created_at.toISOString(),
    };
  }
}
