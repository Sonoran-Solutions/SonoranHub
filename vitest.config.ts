import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['apps/**/*.test.ts', 'packages/**/*.test.ts'],
    fileParallelism: !process.env.DATABASE_URL?.trim(),
  },
});
