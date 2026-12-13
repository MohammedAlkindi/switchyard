import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    // Suites that configure .fleetrc.json commands are not testing approval;
    // tests/trust.test.ts clears this to exercise it.
    env: { FLEET_TRUST_HOOKS: '1' },
    // Every test spins up a real git repo on disk; give slow CI runners headroom.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
