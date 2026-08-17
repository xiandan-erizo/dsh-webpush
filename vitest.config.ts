import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts'],
    environment: 'node',
    // web-push touches network only on actual sendNotification, which the
    // unit tests stub; keep the pool small and fast.
    pool: 'forks',
  },
})
