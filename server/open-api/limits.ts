function positiveInteger(raw: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return parsed > 0 && parsed <= max ? parsed : fallback;
}

/** Each override is independent. The limiter stores absolute expiration times in milliseconds. */
export function openApiLimitsFromEnv(env: NodeJS.ProcessEnv = process.env) {
  function budget(name: string, attempts: number, seconds: number) {
    const prefix = 'OPEN_API_' + name;
    const windowSeconds = positiveInteger(env[prefix + '_WINDOW_SECONDS'], seconds, 2_147_483_647);
    return {
      maxAttempts: positiveInteger(env[prefix + '_LIMIT'], attempts),
      windowMs: windowSeconds * 1000,
    };
  }

  return {
    read: budget('READ', 600, 60),
    write: budget('WRITE', 120, 60),
    create: budget('CREATE', 30, 3600),
    upload: budget('UPLOAD', 120, 600),
    authFailures: budget('AUTH_FAILURE', 30, 600),
  };
}
