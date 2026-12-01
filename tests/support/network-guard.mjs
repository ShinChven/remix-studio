// Blocks every TCP connection to a host that is not this machine, so no test can
// reach a paid AI provider (or anything else on the internet). Every outgoing
// connection in Node, plain or TLS, goes through net.Socket.prototype.connect.
//
// Use it in two ways:
//   - imported by the Vitest setup file, for unit and integration tests;
//   - preloaded with `node --import ./tests/support/network-guard.mjs`, for the
//     server that the end-to-end tests start.
// Extra hosts (for example a CI service container name) can be allowed with
// NETWORK_GUARD_ALLOW=host1,host2.
import net from 'node:net';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::', '::ffff:127.0.0.1']);

const extraHosts = (process.env.NETWORK_GUARD_ALLOW || '')
  .split(',')
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean);

/** Connections the guard refused, in order. Tests check this stays empty. */
export const blockedConnections = [];

export function isAllowedHost(host) {
  if (host === undefined || host === null || host === '') return true; // Node defaults to localhost.
  const normalized = String(host).toLowerCase().replace(/^\[|\]$/g, '');
  if (LOCAL_HOSTS.has(normalized)) return true;
  if (normalized.endsWith('.localhost')) return true;
  if (/^127\./.test(normalized)) return true;
  return extraHosts.includes(normalized);
}

function targetOf(args) {
  const first = args[0];
  if (Array.isArray(first)) return targetOf(first); // Internal normalized form.
  if (first && typeof first === 'object') {
    if (first.path) return { ipc: true };
    return { host: first.host ?? first.hostname, port: first.port };
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) return { ipc: true }; // Unix socket path.
  return { host: typeof args[1] === 'string' ? args[1] : undefined, port: first };
}

const GUARD_FLAG = Symbol.for('remix-studio.network-guard');

export function installNetworkGuard() {
  if (globalThis[GUARD_FLAG]) return;
  globalThis[GUARD_FLAG] = true;

  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const target = targetOf(args);
    if (!target.ipc && !isAllowedHost(target.host)) {
      const message = `Network guard: blocked connection to ${target.host}:${target.port}. Tests may only reach localhost, so no real provider is ever called.`;
      blockedConnections.push(`${target.host}:${target.port}`);
      console.error(message);
      const error = Object.assign(new Error(message), { code: 'ENETWORKGUARD' });
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return originalConnect.apply(this, args);
  };
}

installNetworkGuard();
