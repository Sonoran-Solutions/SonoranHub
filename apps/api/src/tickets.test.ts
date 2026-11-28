import { describe } from 'vitest';

import { InMemoryProjectStore } from './projectStore.js';
import { ticketApiTestSuite } from './ticketApiTestSuite.js';

describe('Editable projects and tickets API in memory', () => {
  const store = new InMemoryProjectStore();
  ticketApiTestSuite(() => ({ store }));
});
