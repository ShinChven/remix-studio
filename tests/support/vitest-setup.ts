// Loaded before every Vitest file. Blocks connections to anything but this
// machine, and fails the file if any were attempted, so a test can never call
// a real (paid) AI provider, even through a code path that swallows errors.
import { afterAll, expect } from 'vitest';
import { blockedConnections } from './network-guard.mjs';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET ||= 'test-jwt-secret-not-for-production';
process.env.PROVIDER_ENCRYPTION_KEY ||= '0'.repeat(64);

afterAll(() => {
  expect(blockedConnections, 'Tests tried to reach hosts outside this machine').toEqual([]);
});
