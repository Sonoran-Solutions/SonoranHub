import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

import { PostgresProjectStore } from './projectStore.js';

const { Pool } = pg;
const hasDatabase = Boolean(process.env.DATABASE_URL?.trim());
const pool = hasDatabase ? new Pool({ connectionString: process.env.DATABASE_URL }) : undefined;
const projectIds = ['pg-project-store-hub', 'pg-project-store-dualdex'];

async function clearFixtures(): Promise<void> {
  await pool?.query('DELETE FROM projects WHERE id = ANY($1::text[])', [projectIds]);
  await pool?.query('DELETE FROM project_seed_exclusions WHERE id = ANY($1::text[])', [projectIds]);
}

describe.skipIf(!hasDatabase)('PostgresProjectStore', () => {
  let store: PostgresProjectStore;

  beforeAll(async () => {
    await clearFixtures();
    store = new PostgresProjectStore(pool!);
  });

  it('seeds projects once and preserves edited and omitted records', async () => {
    const configured = [
      {
        id: 'pg-project-store-hub',
        name: 'Sonoran Hub',
        description: 'Control plane',
        attentionLabels: ['bug', 'priority'],
        repositories: [{ owner: 'Sonoran-Solutions', name: 'SonoranHub', primary: true }],
      },
      {
        id: 'pg-project-store-dualdex',
        name: 'Dualdex',
        description: 'Multi-model explorer',
        attentionLabels: ['investigation'],
        repositories: [{ owner: 'Sonoran-Solutions', name: 'Dualdex', primary: true }],
      },
    ];

    await store.seedProjectsIfMissing(configured);

    const list = (await store.listProjects()).filter((project) => projectIds.includes(project.id));
    expect(list.map((p) => p.id)).toEqual(['pg-project-store-dualdex', 'pg-project-store-hub']);

    const hub = await store.getProject('pg-project-store-hub');
    expect(hub).not.toBeNull();
    expect(hub!.name).toBe('Sonoran Hub');
    expect(hub!.repositories).toHaveLength(1);
    expect(hub!.repositories[0]!.owner).toBe('Sonoran-Solutions');

    expect(hub?.keyPrefix).toBe('PPSH');
    await store.updateProject('pg-project-store-dualdex', {
      name: 'Edited',
      status: 'idea',
      repositories: [],
    });
    await store.seedProjectsIfMissing([configured[0]!]);
    await store.seedProjectsIfMissing(configured);
    expect(await store.getProject('pg-project-store-dualdex')).toMatchObject({
      name: 'Edited',
      status: 'idea',
      configured: true,
      repositories: [],
    });
  });

  it('persists and retrieves normalized GitHub snapshots', async () => {
    await store.seedProjectsIfMissing([
      {
        id: 'pg-project-store-hub',
        name: 'Sonoran Hub',
        attentionLabels: [],
        repositories: [{ owner: 'Sonoran-Solutions', name: 'SonoranHub', primary: true }],
      },
    ]);
    const snapshot = {
      id: '11111111-2222-3333-4444-555555555555',
      projectId: 'pg-project-store-hub',
      collectedAt: new Date().toISOString(),
      freshness: 'fresh' as const,
      data: {
        repositories: [
          {
            owner: 'Sonoran-Solutions',
            name: 'SonoranHub',
            primary: true,
            snapshot: {
              owner: 'Sonoran-Solutions',
              name: 'SonoranHub',
              defaultBranch: 'main',
              isPrivate: false,
              isArchived: false,
              description: 'Control plane',
              primaryLanguage: 'TypeScript',
              updatedAt: new Date().toISOString(),
              pushedAt: new Date().toISOString(),
              url: 'https://github.com/Sonoran-Solutions/SonoranHub',
            },
            ciState: 'success' as const,
            latestCi: null,
            openPullRequests: [],
            attentionIssues: [],
            openPrCount: 0,
            openPrHasMore: false,
            openIssueCount: 0,
            openIssueHasMore: false,
            attentionIssueCount: 0,
            attentionIssueHasMore: false,
            freshness: 'fresh' as const,
          },
        ],
        attention: {
          failingCi: 0,
          openPullRequests: 0,
          attentionIssues: 0,
          attentionIssuesHasMore: false,
        },
      },
      createdAt: new Date().toISOString(),
    };

    await store.saveGitHubSnapshot(snapshot);
    const loaded = await store.getLatestGitHubSnapshot('pg-project-store-hub');
    expect(loaded).not.toBeNull();
    expect(loaded!.id).toBe(snapshot.id);
    expect(loaded!.freshness).toBe('fresh');
    expect(loaded!.data.repositories[0]!.name).toBe('SonoranHub');
  });

  afterAll(async () => {
    await clearFixtures();
    await pool?.end();
  });
});
