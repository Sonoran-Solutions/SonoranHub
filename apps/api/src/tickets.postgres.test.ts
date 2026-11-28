import pg from 'pg';
import { describe } from 'vitest';

import { PostgresProjectStore } from './projectStore.js';
import { ticketApiTestSuite } from './ticketApiTestSuite.js';
import { PostgresTicketStore } from './ticketStore.js';

const connectionString = process.env.DATABASE_URL?.trim();

describe.skipIf(!connectionString)('Editable projects and tickets API in PostgreSQL', () => {
  const pool = new pg.Pool({ connectionString });
  ticketApiTestSuite(
    () => ({ store: new PostgresProjectStore(pool), ticketStore: new PostgresTicketStore(pool) }),
    async (projectIds) => {
      try {
        await pool.query('DELETE FROM projects WHERE id = ANY($1::text[])', [projectIds]);
        await pool.query('DELETE FROM project_seed_exclusions WHERE id = ANY($1::text[])', [
          projectIds,
        ]);
      } finally {
        await pool.end();
      }
    },
  );
});
