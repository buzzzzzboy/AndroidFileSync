// Talks to the control endpoint that runs inside the AndroidFileSync macOS app
// (AndroidFileSync/AndroidFileSync/Managers/ControlServer.swift).
//
// The app writes its port and a per-launch token to a discovery file. The file is
// re-read on every call, so restarting the app (new port, new token) needs no MCP restart.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_DISCOVERY_FILE = join(
  homedir(),
  'Library',
  'Application Support',
  'AndroidFileSync',
  'mcp-control.json',
);

const ENABLE_HINT =
  'Open AndroidFileSync and turn on "Allow MCP Control" in the app menu ' +
  '(AndroidFileSync → Allow MCP Control).';

/** An error whose message is meant to be shown to the model / user as-is. */
export class AppError extends Error {
  constructor(message, { code = 'app_error', status } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Resolves where the app listens and the bearer token.
 * AFS_CONTROL_URL + AFS_CONTROL_TOKEN override the discovery file (useful for testing);
 * AFS_CONTROL_FILE points at a different discovery file.
 */
export async function resolveConnection(env = process.env) {
  if (env.AFS_CONTROL_URL && env.AFS_CONTROL_TOKEN) {
    return { url: env.AFS_CONTROL_URL.replace(/\/+$/, ''), token: env.AFS_CONTROL_TOKEN };
  }

  const file = env.AFS_CONTROL_FILE || DEFAULT_DISCOVERY_FILE;
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new AppError(`AndroidFileSync control is not available (no ${file}). ${ENABLE_HINT}`, {
        code: 'app_not_running',
      });
    }
    throw new AppError(`Cannot read ${file}: ${err.message}`, { code: 'discovery_unreadable' });
  }

  let info;
  try {
    info = JSON.parse(raw);
  } catch {
    throw new AppError(`${file} is not valid JSON. Toggle "Allow MCP Control" off and on again.`, {
      code: 'discovery_invalid',
    });
  }
  const url = info.url || (info.port ? `http://127.0.0.1:${info.port}` : null);
  if (!url || typeof info.token !== 'string' || !info.token) {
    throw new AppError(`${file} is missing url/token. Toggle "Allow MCP Control" off and on again.`, {
      code: 'discovery_invalid',
    });
  }
  return { url: url.replace(/\/+$/, ''), token: info.token };
}

export function createAppClient({ env = process.env, timeoutMs = 60_000, fetchImpl = fetch } = {}) {
  async function request(method, path, body) {
    const { url, token } = await resolveConnection(env);
    let res;
    try {
      res = await fetchImpl(url + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err.name === 'TimeoutError') {
        throw new AppError(`AndroidFileSync did not answer within ${timeoutMs / 1000}s.`, { code: 'timeout' });
      }
      throw new AppError(
        `Cannot reach AndroidFileSync at ${url} (${err.cause?.code || err.message}). ` +
          `The app may have quit. ${ENABLE_HINT}`,
        { code: 'app_unreachable' },
      );
    }

    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      throw new AppError(`AndroidFileSync sent a non-JSON reply (HTTP ${res.status}).`, {
        code: 'bad_response',
        status: res.status,
      });
    }

    if (!res.ok || data.ok === false) {
      const code = data.error?.code || `http_${res.status}`;
      let message = data.error?.message || `HTTP ${res.status}`;
      if (res.status === 401) {
        message += ' The app was probably restarted; try again.';
      }
      throw new AppError(message, { code, status: res.status });
    }
    return data;
  }

  return {
    // Browse
    status: () => request('GET', '/v1/status'),
    list: (path, includeHidden = false) => request('POST', '/v1/list', { path, includeHidden }),
    openFolder: (path) => request('POST', '/v1/open-folder', { path }),
    selection: () => request('GET', '/v1/selection'),
    // Rename
    rename: (path, newName) => request('POST', '/v1/rename', { path, newName }),
    batchRename: (renames) => request('POST', '/v1/batch-rename', { renames }),
    // File operations
    createFolder: (parentPath, name) => request('POST', '/v1/create-folder', { parentPath, name }),
    trash: (paths) => request('POST', '/v1/trash', { paths }),
    listTrash: () => request('GET', '/v1/trash'),
    restore: (ids) => request('POST', '/v1/restore', { ids }),
    copy: (paths, destination, onConflict) => request('POST', '/v1/copy', { paths, destination, onConflict }),
    move: (paths, destination, onConflict) => request('POST', '/v1/move', { paths, destination, onConflict }),
    // Transfers
    download: (paths, localDirectory, onConflict) =>
      request('POST', '/v1/download', { paths, localDirectory, onConflict }),
    upload: (localPaths, destination, onConflict) =>
      request('POST', '/v1/upload', { localPaths, destination, onConflict }),
    transfers: () => request('GET', '/v1/transfers'),
  };
}
