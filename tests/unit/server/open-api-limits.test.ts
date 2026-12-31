import { expect, test } from 'vitest';
import { openApiLimitsFromEnv } from '../../../server/open-api/limits';

test('an unconfigured server retains all previous budgets', () => {
  expect(openApiLimitsFromEnv({})).toEqual({
    read: { maxAttempts: 600, windowMs: 60_000 },
    write: { maxAttempts: 120, windowMs: 60_000 },
    create: { maxAttempts: 30, windowMs: 3_600_000 },
    upload: { maxAttempts: 120, windowMs: 600_000 },
    authFailures: { maxAttempts: 30, windowMs: 600_000 },
  });
});

test.each([
  ['READ', 'read'], ['WRITE', 'write'], ['CREATE', 'create'],
  ['UPLOAD', 'upload'], ['AUTH_FAILURE', 'authFailures'],
])('configures %s independently', (name, bucket) => {
  expect(openApiLimitsFromEnv({
    [`OPEN_API_${name}_LIMIT`]: ' 17 ',
    [`OPEN_API_${name}_WINDOW_SECONDS`]: '42',
  })).toEqual({ ...openApiLimitsFromEnv({}), [bucket]: { maxAttempts: 17, windowMs: 42_000 } });
});

test.each(['', ' ', '0', '-1', '1.2', '1e3', '60s', 'Infinity', '9007199254740992'])(
  'invalid count %j preserves the valid upload window', (value) => {
    expect(openApiLimitsFromEnv({ OPEN_API_UPLOAD_LIMIT: value, OPEN_API_UPLOAD_WINDOW_SECONDS: '60' }).upload)
      .toEqual({ maxAttempts: 120, windowMs: 60_000 });
  },
);

test('rejects an excessive window without discarding the count', () => {
  expect(openApiLimitsFromEnv({ OPEN_API_READ_LIMIT: '5', OPEN_API_READ_WINDOW_SECONDS: '2147483648' }).read)
    .toEqual({ maxAttempts: 5, windowMs: 60_000 });
});
