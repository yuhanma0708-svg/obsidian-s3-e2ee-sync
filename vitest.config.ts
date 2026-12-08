import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { environment: 'node', pool: 'threads', include: ['tests/**/*.test.{ts,mjs}'], restoreMocks: true },
});
