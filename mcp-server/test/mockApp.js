// HTTP mock of the control endpoint in ControlServer.swift / ContentView.registerControlHandlers.
// Models a tiny device filesystem so tools can be tested end to end.
import { createServer } from 'node:http';

export const TOKEN = 'test-token';

const parentOf = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const join = (d, n) => (d.endsWith('/') ? d + n : `${d}/${n}`);

export function createMockApp() {
  const state = {
    connected: true,
    currentPath: '/sdcard',
    selection: [],
    /** path → { dir: boolean, size: number, modified: string } */
    fs: new Map(),
    trash: [],
    macFiles: new Set(),
    downloads: [],
    uploads: [],
    requests: [],
  };

  state.reset = (paths = {}) => {
    state.fs = new Map([['/sdcard', { dir: true, size: 0 }]]);
    for (const [p, meta] of Object.entries(paths)) state.addPath(p, meta);
    state.trash = [];
    state.selection = [];
    state.macFiles = new Set();
    state.downloads = [];
    state.uploads = [];
    state.connected = true;
  };
  state.addPath = (p, meta = {}) => {
    let parent = parentOf(p);
    while (parent !== '/' && !state.fs.has(parent)) {
      state.fs.set(parent, { dir: true, size: 0 });
      parent = parentOf(parent);
    }
    state.fs.set(p, { dir: p.endsWith('/') || !!meta.dir, size: meta.size ?? 100, modified: meta.modified ?? '2026-01-02T03:04:05Z' });
  };
  state.reset();

  const children = (dir) =>
    [...state.fs.keys()].filter((p) => p !== dir && parentOf(p) === dir).sort();
  const entry = (p) => {
    const m = state.fs.get(p);
    return { name: baseName(p), path: p, isDirectory: m.dir, size: m.dir ? 0 : m.size, modified: m.modified ?? null };
  };
  const movePath = (from, to) => {
    for (const p of [...state.fs.keys()]) {
      if (p === from || p.startsWith(from + '/')) {
        const meta = state.fs.get(p);
        state.fs.delete(p);
        state.fs.set(to + p.slice(from.length), meta);
      }
    }
  };
  const copyPath = (from, to) => {
    for (const p of [...state.fs.keys()]) {
      if (p === from || p.startsWith(from + '/')) state.fs.set(to + p.slice(from.length), { ...state.fs.get(p) });
    }
  };
  const tree = (p) => [...state.fs.keys()].filter((q) => q.startsWith(p + '/') && !state.fs.get(q).dir);

  class HttpError extends Error {
    constructor(status, code, message) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }
  const need = () => {
    if (!state.connected) throw new HttpError(409, 'device_not_connected', 'No Android device is connected.');
  };
  const exists = (p) => {
    if (!state.fs.has(p)) throw new HttpError(404, 'not_found', `${p} does not exist on the device.`);
  };

  const routes = {
    'GET /v1/status': () => ({
      ok: true, apiVersion: 1, appVersion: '2.3.3', ready: true,
      device: {
        connected: state.connected, deviceName: 'Pixel 9', deviceSerial: 'ABC123', connectionType: 'USB',
        currentPath: state.currentPath, selectionCount: state.selection.length,
      },
    }),
    'POST /v1/list': ({ path, includeHidden }) => {
      need();
      exists(path);
      const entries = children(path).map(entry).filter((e) => includeHidden || !e.name.startsWith('.'));
      entries.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
      return { path, count: entries.length, entries };
    },
    'POST /v1/open-folder': ({ path }) => {
      need();
      exists(path);
      state.currentPath = path;
      return { currentPath: path };
    },
    'GET /v1/selection': () => ({ currentPath: state.currentPath, items: state.selection.map(entry) }),
    'POST /v1/rename': ({ path, newName }) => {
      need();
      const newPath = join(parentOf(path), newName);
      if (path === newPath) return { oldPath: path, newPath };
      if (state.fs.has(newPath)) throw new HttpError(409, 'already_exists', `"${newName}" already exists in this folder. Choose a different name.`);
      if (!state.fs.has(path)) throw new HttpError(422, 'operation_failed', `Cannot rename '${baseName(path)}': File not found`);
      movePath(path, newPath);
      return { oldPath: path, newPath };
    },
    'POST /v1/batch-rename': ({ renames }) => {
      need();
      const renamed = [];
      const failed = [];
      for (const { path, newName } of renames) {
        const newPath = join(parentOf(path), newName);
        if (state.fs.has(newPath)) failed.push({ item: path, error: 'already exists' });
        else if (!state.fs.has(path)) failed.push({ item: path, error: 'File not found' });
        else {
          movePath(path, newPath);
          renamed.push({ oldPath: path, newPath });
        }
      }
      return { renamed, failed };
    },
    'POST /v1/create-folder': ({ parentPath, name }) => {
      need();
      exists(parentPath);
      const p = join(parentPath, name);
      if (state.fs.has(p)) throw new HttpError(409, 'already_exists', `${p} already exists.`);
      state.fs.set(p, { dir: true, size: 0 });
      return { path: p };
    },
    'POST /v1/trash': ({ paths }) => {
      need();
      const trashed = [];
      const failed = [];
      for (const p of paths) {
        if (p === '/sdcard') throw new HttpError(400, 'invalid_argument', 'Refusing to modify the storage root /sdcard.');
        if (!state.fs.has(p)) {
          failed.push({ item: p, error: `${p} does not exist on the device.` });
          continue;
        }
        const id = `ID-${state.trash.length + 1}`;
        const trashPath = `/sdcard/.AndroidFileSync_Trash/${id}`;
        state.trash.push({ id, name: baseName(p), originalPath: p, isDirectory: state.fs.get(p).dir, deletedAt: '2026-12-25T10:00:00Z', trashPath });
        movePath(p, trashPath);
        trashed.push(p);
      }
      return { trashed, failed };
    },
    'GET /v1/trash': () => ({ items: state.trash.map(({ trashPath, ...rest }) => rest) }),
    'POST /v1/restore': ({ ids }) => {
      need();
      const restored = [];
      const failed = [];
      for (const id of ids) {
        const item = state.trash.find((t) => t.id === id);
        if (!item) failed.push({ item: id, error: "Not in the app's Trash." });
        else if (state.fs.has(item.originalPath)) failed.push({ item: id, error: `${item.originalPath} already exists. Rename or move it first.` });
        else {
          movePath(item.trashPath, item.originalPath);
          state.trash = state.trash.filter((t) => t !== item);
          restored.push({ id, path: item.originalPath });
        }
      }
      return { restored, failed };
    },
    ...Object.fromEntries(
      ['copy', 'move'].map((op) => [
        `POST /v1/${op}`,
        ({ paths, destination, onConflict = 'fail' }) => {
          need();
          if (!state.fs.has(destination)) state.fs.set(destination, { dir: true, size: 0 });
          const done = [];
          const skipped = [];
          const failed = [];
          const plan = [];
          for (const p of paths) {
            if (!state.fs.has(p)) {
              failed.push({ item: p, error: `${p} does not exist on the device.` });
              continue;
            }
            let to = join(destination, baseName(p));
            if (state.fs.has(to)) {
              if (onConflict === 'fail') throw new HttpError(409, 'already_exists', `Already in ${destination}: ${baseName(p)}. Nothing was ${op === 'move' ? 'moved' : 'copied'}.`);
              if (onConflict === 'skip') {
                skipped.push(p);
                continue;
              }
              const dot = baseName(p).lastIndexOf('.');
              const stem = dot > 0 ? baseName(p).slice(0, dot) : baseName(p);
              const ext = dot > 0 ? baseName(p).slice(dot) : '';
              to = join(destination, `${stem}_copy${ext}`);
            }
            plan.push([p, to]);
          }
          for (const [from, to] of plan) {
            (op === 'move' ? movePath : copyPath)(from, to);
            done.push({ from, to });
          }
          return { done, skipped, failed };
        },
      ]),
    ),
    'POST /v1/download': ({ paths, localDirectory, onConflict = 'fail' }) => {
      need();
      const dir = localDirectory.replace(/^~/, '/Users/me');
      const plan = [];
      const failed = [];
      for (const p of paths) {
        if (!state.fs.has(p)) {
          failed.push({ item: p, error: `${p} does not exist on the device.` });
          continue;
        }
        if (state.fs.get(p).dir) {
          for (const f of tree(p)) plan.push({ local: join(dir, baseName(p) + f.slice(p.length)), size: state.fs.get(f).size });
        } else plan.push({ local: join(dir, baseName(p)), size: state.fs.get(p).size });
      }
      const conflicts = plan.filter((x) => state.macFiles.has(x.local)).map((x) => x.local);
      if (conflicts.length && onConflict === 'fail') throw new HttpError(409, 'already_exists', `${conflicts.length} file(s) already exist on the Mac. Nothing was downloaded.`);
      const queued = plan.filter((x) => !conflicts.includes(x.local));
      state.downloads.push(...queued);
      return {
        queuedCount: queued.length, totalBytes: queued.reduce((a, x) => a + x.size, 0),
        skipped: conflicts, failed, sample: queued.map((x) => x.local).slice(0, 50),
      };
    },
    'POST /v1/upload': ({ localPaths, destination }) => {
      need();
      const queued = localPaths.map((l) => join(destination, baseName(l)));
      state.uploads.push(...queued);
      return { queuedCount: queued.length, totalBytes: queued.length * 1000, skipped: [], failed: [], sample: queued };
    },
    'GET /v1/transfers': () => ({
      downloads: { active: state.downloads.length > 0, completed: 1, total: state.downloads.length, scanning: false },
      uploads: { active: false, completed: 0, total: 0, scanning: false },
    }),
  };

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      state.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const reply = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        return reply(401, { ok: false, error: { code: 'unauthorized', message: 'Missing or invalid bearer token.' } });
      }
      const route = routes[`${req.method} ${req.url}`];
      if (!route) return reply(404, { ok: false, error: { code: 'not_found', message: 'Unknown route.' } });
      try {
        reply(200, route(body ? JSON.parse(body) : {}));
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        reply(err.status, { ok: false, error: { code: err.code, message: err.message } });
      }
    });
  });

  return {
    state,
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    close: () => new Promise((r) => server.close(r)),
  };
}
