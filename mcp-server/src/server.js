import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AppError } from './appClient.js';
import { globToRegExp, planBatchRename } from './batchRename.js';

export const SERVER_NAME = 'androidfilesync';
export const SERVER_VERSION = '0.2.0';

// ── Shared schemas ────────────────────────────────────────────────────────────

const devicePath = (what) =>
  z
    .string()
    .min(2)
    .startsWith('/', 'must be an absolute path on the Android device, e.g. /sdcard/Download')
    .describe(what);

const devicePaths = (what) => z.array(devicePath('Absolute device path')).min(1).max(500).describe(what);

const itemName = (what) =>
  z
    .string()
    .min(1)
    .max(255)
    .refine((v) => !v.includes('/'), 'must be a name, not a path (no "/")')
    .refine((v) => v.trim() !== '.' && v.trim() !== '..', 'cannot be "." or ".."')
    .describe(what);

const onConflictDevice = z
  .enum(['fail', 'skip', 'keep_both'])
  .default('fail')
  .describe(
    'If an item with the same name is already at the destination: fail (default, change nothing), ' +
      'skip that item, or keep_both (save as name_copy). Existing items are never overwritten.',
  );

const onConflictTransfer = z
  .enum(['fail', 'skip'])
  .default('fail')
  .describe('If a file already exists at the destination: fail (default, transfer nothing) or skip it. Never overwrites.');

const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

// ── Formatting helpers ────────────────────────────────────────────────────────

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes ?? 0} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

function entryLine(e) {
  if (e.isDirectory) return `📁 ${e.name}/`;
  const date = e.modified ? `  ${e.modified.slice(0, 10)}` : '';
  return `   ${e.name}  (${formatBytes(e.size)}${date})`;
}

function failuresText(failed) {
  if (!failed?.length) return '';
  return `\nFailed (${failed.length}):\n` + failed.map((f) => `  ✗ ${f.item}: ${f.error}`).join('\n');
}

function listText(title, items, max = 20) {
  if (!items?.length) return '';
  const shown = items.slice(0, max).map((s) => `  ${s}`).join('\n');
  return `\n${title} (${items.length}):\n${shown}${items.length > max ? `\n  … and ${items.length - max} more` : ''}`;
}

function errorResult(err) {
  const message = err instanceof AppError ? err.message : `Unexpected error: ${err?.message ?? err}`;
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function ok(text, structuredContent) {
  return { content: [{ type: 'text', text }], structuredContent };
}

/** Wraps a handler so AppErrors become tool errors instead of protocol errors. */
const safe = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (err) {
    return errorResult(err);
  }
};

/**
 * Builds the MCP server. `app` is the client from createAppClient() (injectable for tests).
 */
export function createServer(app) {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Controls the AndroidFileSync desktop app on this Mac, which manages files on a connected ' +
        'Android device over ADB. Device paths are absolute Android paths (e.g. /sdcard/DCIM/Camera), ' +
        'not Mac paths. Start with get_status. Look before you change: list_files before renaming, ' +
        'moving or trashing, and run batch_rename with dry_run first. Deleting is only to the app\'s ' +
        'Trash (move_to_trash), which restore_from_trash undoes. Nothing overwrites existing items.',
    },
  );

  // ── Browse ──────────────────────────────────────────────────────────────────

  server.registerTool(
    'get_status',
    {
      title: 'Get AndroidFileSync status',
      description:
        'Shows whether the AndroidFileSync app is reachable, which Android device is connected ' +
        '(name, serial, USB or WiFi), the device folder currently open in the app and how many items are selected.',
      inputSchema: {},
      outputSchema: {
        appVersion: z.string(),
        ready: z.boolean(),
        device: z
          .object({
            connected: z.boolean(),
            deviceName: z.string(),
            deviceSerial: z.string().nullable().optional(),
            connectionType: z.string(),
            currentPath: z.string(),
            selectionCount: z.number().optional(),
          })
          .nullable()
          .optional(),
      },
      annotations: READ,
    },
    safe(async () => {
      const s = await app.status();
      const d = s.device;
      const text = !s.ready
        ? `AndroidFileSync ${s.appVersion} is running, but its main window is not ready yet.`
        : d.connected
          ? `Connected to ${d.deviceName} via ${d.connectionType}` +
            (d.deviceSerial ? ` (serial ${d.deviceSerial})` : '') +
            `. The app is showing ${d.currentPath}` +
            (d.selectionCount ? ` with ${d.selectionCount} item(s) selected.` : '.')
          : 'AndroidFileSync is running, but no Android device is connected.';
      return ok(text, { appVersion: s.appVersion, ready: s.ready, device: d ?? null });
    }),
  );

  server.registerTool(
    'list_files',
    {
      title: 'List a folder on the Android device',
      description:
        'Lists the files and folders in a device folder (folders first, then by name) with sizes and dates. ' +
        'Does not change what the app shows; use open_folder for that.',
      inputSchema: {
        path: devicePath('Folder to list, e.g. /sdcard/Download'),
        include_hidden: z.boolean().default(false).describe('Include names starting with "."'),
        pattern: z.string().optional().describe('Only names matching this glob, e.g. "*.jpg" (case-insensitive)'),
        limit: z.number().int().min(1).max(2000).default(200).describe('Maximum entries to return'),
        offset: z.number().int().min(0).default(0).describe('Entries to skip, for paging'),
      },
      annotations: READ,
    },
    safe(async ({ path, include_hidden, pattern, limit, offset }) => {
      const r = await app.list(path, include_hidden);
      const re = pattern ? globToRegExp(pattern) : null;
      const matching = re ? r.entries.filter((e) => re.test(e.name)) : r.entries;
      const page = matching.slice(offset, offset + limit);
      const folders = matching.filter((e) => e.isDirectory).length;
      const header =
        `${r.path}: ${matching.length} item(s)` +
        (re ? ` matching ${pattern}` : '') +
        ` (${folders} folder(s), ${matching.length - folders} file(s))`;
      const more =
        offset + page.length < matching.length
          ? `\n… ${matching.length - offset - page.length} more; call again with offset ${offset + page.length}.`
          : '';
      const body = page.length ? '\n' + page.map(entryLine).join('\n') : '';
      return ok(header + body + more, {
        path: r.path,
        total: matching.length,
        offset,
        entries: page,
      });
    }),
  );

  server.registerTool(
    'open_folder',
    {
      title: 'Open a folder in the app',
      description: 'Makes the AndroidFileSync window navigate to a device folder, so the user sees it.',
      inputSchema: { path: devicePath('Folder to show, e.g. /sdcard/DCIM/Camera') },
      annotations: { ...READ, readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    safe(async ({ path }) => {
      const r = await app.openFolder(path);
      return ok(`The app now shows ${r.currentPath}.`, r);
    }),
  );

  server.registerTool(
    'get_selection',
    {
      title: 'Get the items selected in the app',
      description:
        'Returns the files and folders the user has selected in the AndroidFileSync window, so you can act on ' +
        '"these files" or "the selected photos".',
      inputSchema: {},
      annotations: READ,
    },
    safe(async () => {
      const r = await app.selection();
      const text = r.items.length
        ? `${r.items.length} item(s) selected in ${r.currentPath}:\n` + r.items.map(entryLine).join('\n')
        : `Nothing is selected (the app is showing ${r.currentPath}).`;
      return ok(text, r);
    }),
  );

  // ── Rename ──────────────────────────────────────────────────────────────────

  server.registerTool(
    'rename_file',
    {
      title: 'Rename file or folder on the Android device',
      description:
        'Renames one file or folder on the connected Android device through the AndroidFileSync app; ' +
        'the app refreshes its file list afterwards. The item stays in the same folder: new_name is ' +
        'just the new name (no "/"). Fails without changing anything if an item with that name ' +
        'already exists. For many files use batch_rename.',
      inputSchema: {
        path: devicePath('Absolute path of the existing item on the device, e.g. /sdcard/Download/report.pdf'),
        new_name: itemName('New name for the item, including any extension, e.g. report-2026.pdf'),
      },
      outputSchema: { oldPath: z.string(), newPath: z.string() },
      annotations: WRITE,
    },
    safe(async ({ path, new_name }) => {
      const r = await app.rename(path, new_name);
      const text =
        r.oldPath === r.newPath ? `Nothing to do: ${r.oldPath} already has that name.` : `Renamed ${r.oldPath} → ${r.newPath}`;
      return ok(text, { oldPath: r.oldPath, newPath: r.newPath });
    }),
  );

  server.registerTool(
    'batch_rename',
    {
      title: 'Rename many files by rule',
      description:
        'Renames many items at once using rules, applied in this order: find/replace on the name (without ' +
        'extension) → extension change → template → letter case. Template placeholders: {name} (name without ' +
        'extension, after find/replace), {ext} (extension with dot), {n} (counter, zero-padded), {date} ' +
        '(modification date YYYY-MM-DD), {parent} (folder name). Examples: template "IMG_{n}{ext}" numbers ' +
        'photos; find " " replace "_" swaps spaces; extension "jpg" changes .jpeg to .jpg. ' +
        'dry_run defaults to true and only returns the preview: show it to the user, then call again with ' +
        'dry_run false and the same arguments to apply. Nothing is applied if any planned name is invalid ' +
        'or collides.',
      inputSchema: {
        folder: devicePath('Rename items in this folder (use with pattern). Give either folder or paths.').optional(),
        paths: devicePaths('Rename exactly these items. Give either folder or paths.').optional(),
        pattern: z.string().optional().describe('With folder: only names matching this glob, e.g. "*.jpg"'),
        include_folders: z.boolean().default(false).describe('With folder: also rename sub-folders'),
        include_hidden: z.boolean().default(false).describe('With folder: also rename names starting with "."'),
        find: z.string().optional().describe('Text (or regex) to find in the name without extension'),
        replace: z.string().default('').describe('Replacement for find; with regex, $1 etc. refer to groups'),
        regex: z.boolean().default(false).describe('Treat find as a JavaScript regular expression'),
        ignore_case: z.boolean().default(false).describe('Case-insensitive find'),
        template: z.string().default('{name}{ext}').describe('New name template, e.g. "{date}_{n}{ext}"'),
        extension: z.string().optional().describe('New extension without dot ("" removes it); files only'),
        letter_case: z.enum(['none', 'lower', 'upper']).default('none').describe('Change letter case of the result'),
        start: z.number().int().min(0).default(1).describe('First value of {n}'),
        pad: z.number().int().min(1).max(10).optional().describe('Digits for {n}; default fits the item count'),
        sort: z.enum(['name', 'modified']).default('name').describe('Order used for {n}'),
        dry_run: z.boolean().default(true).describe('true = preview only (default); false = apply'),
      },
      annotations: WRITE,
    },
    safe(async (args) => {
      if (!!args.folder === !!args.paths) {
        throw new AppError('Give either folder (with an optional pattern) or paths, not both.');
      }

      // Gather the items and, per parent folder, the names already there (for collision checks).
      const siblingsByParent = new Map();
      let items = [];
      if (args.folder) {
        const r = await app.list(args.folder, true);
        siblingsByParent.set(r.path, new Set(r.entries.map((e) => e.name)));
        const re = args.pattern ? globToRegExp(args.pattern) : null;
        items = r.entries.filter(
          (e) =>
            (args.include_folders || !e.isDirectory) &&
            (args.include_hidden || !e.name.startsWith('.')) &&
            (!re || re.test(e.name)),
        );
      } else {
        const parents = [...new Set(args.paths.map((p) => p.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/'))];
        if (parents.length > 20) throw new AppError('paths span more than 20 folders; rename folder by folder.');
        const byPath = new Map();
        for (const parent of parents) {
          const r = await app.list(parent, true);
          siblingsByParent.set(r.path, new Set(r.entries.map((e) => e.name)));
          for (const e of r.entries) byPath.set(e.path, e);
        }
        const missing = [];
        for (const p of args.paths) {
          const e = byPath.get(p.replace(/\/+$/, ''));
          if (e) items.push(e);
          else missing.push(p);
        }
        if (missing.length) throw new AppError(`Not found on the device: ${missing.join(', ')}`);
      }
      if (!items.length) throw new AppError('No items matched; nothing to rename.');

      let result;
      try {
        result = planBatchRename(
          items,
          {
            find: args.find,
            replace: args.replace,
            regex: args.regex,
            ignoreCase: args.ignore_case,
            template: args.template,
            extension: args.extension,
            letterCase: args.letter_case,
            start: args.start,
            pad: args.pad,
            sort: args.sort,
          },
          siblingsByParent,
        );
      } catch (err) {
        throw new AppError(err.message);
      }
      const { plan, errors } = result;
      const changes = plan.filter((p) => !p.unchanged);
      const preview = changes.slice(0, 50).map((p) => `  ${p.oldName} → ${p.newName}`).join('\n');
      const more = changes.length > 50 ? `\n  … and ${changes.length - 50} more` : '';
      const problems = errors.length
        ? `\nProblems (${errors.length}), fix the rules first:\n` + errors.map((e) => `  ✗ ${e.path}: ${e.error}`).join('\n')
        : '';
      const unchanged = plan.length - changes.length;
      const structured = {
        dryRun: args.dry_run,
        changes: changes.map(({ path, oldName, newName, newPath }) => ({ path, oldName, newName, newPath })),
        unchanged,
        errors,
      };

      if (args.dry_run || errors.length || !changes.length) {
        const head = errors.length
          ? `Cannot apply: ${errors.length} problem(s) found.`
          : !changes.length
            ? 'Nothing to rename: the rules leave every name unchanged.'
            : `Preview: ${changes.length} item(s) would be renamed` +
              (unchanged ? ` (${unchanged} unchanged)` : '') +
              '. Nothing has been changed yet; call again with dry_run false to apply.';
        return {
          ...ok(`${head}\n${preview}${more}${problems}`, structured),
          ...(errors.length && !args.dry_run ? { isError: true } : {}),
        };
      }

      const r = await app.batchRename(changes.map((p) => ({ path: p.path, newName: p.newName })));
      const text =
        `Renamed ${r.renamed.length} of ${changes.length} item(s).` +
        listText('Renamed', r.renamed.map((x) => `${x.oldPath.split('/').pop()} → ${x.newPath.split('/').pop()}`), 50) +
        failuresText(r.failed);
      return ok(text, { ...structured, dryRun: false, renamed: r.renamed, failed: r.failed });
    }),
  );

  // ── File operations ─────────────────────────────────────────────────────────

  server.registerTool(
    'create_folder',
    {
      title: 'Create a folder on the Android device',
      description: 'Creates a new folder inside an existing device folder. Fails if the name is already taken.',
      inputSchema: {
        parent_path: devicePath('Existing folder to create it in, e.g. /sdcard/Documents'),
        name: itemName('Name of the new folder'),
      },
      annotations: WRITE,
    },
    safe(async ({ parent_path, name }) => {
      const r = await app.createFolder(parent_path, name);
      return ok(`Created ${r.path}`, r);
    }),
  );

  server.registerTool(
    'move_to_trash',
    {
      title: "Move items to the app's Trash",
      description:
        "Moves files or folders into AndroidFileSync's Trash on the device (not a permanent delete). " +
        'They can be brought back with restore_from_trash. Confirm with the user before trashing many items.',
      inputSchema: { paths: devicePaths('Items to move to Trash') },
      annotations: { ...WRITE, destructiveHint: true },
    },
    safe(async ({ paths }) => {
      const r = await app.trash(paths);
      const text =
        `Moved ${r.trashed.length} of ${paths.length} item(s) to the app's Trash (undo with restore_from_trash).` +
        listText('Trashed', r.trashed) +
        failuresText(r.failed);
      return { ...ok(text, r), ...(r.trashed.length === 0 ? { isError: true } : {}) };
    }),
  );

  server.registerTool(
    'list_trash',
    {
      title: "List the app's Trash",
      description: "Lists items in AndroidFileSync's Trash with their original location and the id needed to restore them.",
      inputSchema: {},
      annotations: READ,
    },
    safe(async () => {
      const r = await app.listTrash();
      const text = r.items.length
        ? `${r.items.length} item(s) in Trash:\n` +
          r.items.map((i) => `  [${i.id}] ${i.isDirectory ? '📁 ' : ''}${i.originalPath}  (trashed ${i.deletedAt.slice(0, 16).replace('T', ' ')})`).join('\n')
        : 'The Trash is empty.';
      return ok(text, r);
    }),
  );

  server.registerTool(
    'restore_from_trash',
    {
      title: 'Restore items from Trash',
      description:
        'Moves items from the app\'s Trash back to where they were. Use ids from list_trash. ' +
        'An item is not restored if something already exists at its original path.',
      inputSchema: { ids: z.array(z.string().min(1)).min(1).max(500).describe('Trash item ids from list_trash') },
      annotations: WRITE,
    },
    safe(async ({ ids }) => {
      const r = await app.restore(ids);
      const text =
        `Restored ${r.restored.length} of ${ids.length} item(s).` +
        listText('Restored', r.restored.map((x) => x.path)) +
        failuresText(r.failed);
      return { ...ok(text, r), ...(r.restored.length === 0 ? { isError: true } : {}) };
    }),
  );

  for (const move of [false, true]) {
    const verb = move ? 'move' : 'copy';
    server.registerTool(
      move ? 'move_items' : 'copy_items',
      {
        title: move ? 'Move items on the device' : 'Copy items on the device',
        description:
          `${move ? 'Moves' : 'Copies'} files or folders into another folder on the same Android device ` +
          '(the destination is created if missing). Existing items are never overwritten; see on_conflict.' +
          (move ? '' : ' Copying an item into its own folder saves it as name_copy.'),
        inputSchema: {
          paths: devicePaths(`Items to ${verb}`),
          destination: devicePath(`Folder to ${verb} them into, e.g. /sdcard/Pictures/Trip`),
          on_conflict: onConflictDevice,
        },
        annotations: WRITE,
      },
      safe(async ({ paths, destination, on_conflict }) => {
        const r = await app[verb](paths, destination, on_conflict);
        const text =
          `${move ? 'Moved' : 'Copied'} ${r.done.length} of ${paths.length} item(s) to ${destination}.` +
          listText(move ? 'Moved' : 'Copied', r.done.map((d) => `${d.from} → ${d.to}`)) +
          listText('Skipped', r.skipped) +
          failuresText(r.failed);
        return { ...ok(text, r), ...(r.done.length === 0 && r.failed.length ? { isError: true } : {}) };
      }),
    );
  }

  // ── Transfers ───────────────────────────────────────────────────────────────

  server.registerTool(
    'download_to_mac',
    {
      title: 'Download from the device to the Mac',
      description:
        'Queues device files or whole folders (folder structure kept) for download into a Mac folder, using ' +
        "the app's transfer queue with progress shown in the app. Returns once queued; check progress with " +
        'get_transfer_status.',
      inputSchema: {
        paths: devicePaths('Device files or folders to download'),
        local_directory: z
          .string()
          .min(1)
          .describe('Mac folder to save into, absolute or starting with ~, e.g. ~/Downloads/Phone (created if missing)'),
        on_conflict: onConflictTransfer,
      },
      annotations: WRITE,
    },
    safe(async ({ paths, local_directory, on_conflict }) => {
      const r = await app.download(paths, local_directory, on_conflict);
      const text =
        (r.queuedCount
          ? `Queued ${r.queuedCount} file(s), ${formatBytes(r.totalBytes)}, for download to ${local_directory}. ` +
            'Use get_transfer_status to follow progress.'
          : 'Nothing was queued.') +
        listText('Skipped (already on the Mac)', r.skipped) +
        failuresText(r.failed);
      return { ...ok(text, r), ...(r.queuedCount === 0 && r.failed.length ? { isError: true } : {}) };
    }),
  );

  server.registerTool(
    'upload_from_mac',
    {
      title: 'Upload from the Mac to the device',
      description:
        'Queues Mac files or whole folders (folder structure kept) for upload into a device folder, using ' +
        "the app's transfer queue with progress shown in the app. Checks free space first. Returns once queued; " +
        'check progress with get_transfer_status.',
      inputSchema: {
        local_paths: z
          .array(z.string().min(1))
          .min(1)
          .max(500)
          .describe('Mac files or folders, absolute or starting with ~, e.g. ~/Desktop/photos'),
        destination: devicePath('Device folder to upload into, e.g. /sdcard/Download (created if missing)'),
        on_conflict: onConflictTransfer,
      },
      annotations: WRITE,
    },
    safe(async ({ local_paths, destination, on_conflict }) => {
      const r = await app.upload(local_paths, destination, on_conflict);
      const text =
        (r.queuedCount
          ? `Queued ${r.queuedCount} file(s), ${formatBytes(r.totalBytes)}, for upload to ${destination}. ` +
            'Use get_transfer_status to follow progress.'
          : 'Nothing was queued.') +
        listText('Skipped (already on the device)', r.skipped) +
        failuresText(r.failed);
      return { ...ok(text, r), ...(r.queuedCount === 0 && r.failed.length ? { isError: true } : {}) };
    }),
  );

  server.registerTool(
    'get_transfer_status',
    {
      title: 'Get transfer progress',
      description: 'Shows progress of the downloads and uploads running in the app.',
      inputSchema: {},
      annotations: READ,
    },
    safe(async () => {
      const r = await app.transfers();
      const line = (label, p) =>
        p.scanning
          ? `${label}: preparing…`
          : p.active
            ? `${label}: ${p.completed} of ${p.total} file(s) done`
            : `${label}: idle` + (p.total ? ` (last batch: ${p.completed} of ${p.total})` : '');
      return ok(`${line('Downloads', r.downloads)}\n${line('Uploads', r.uploads)}`, r);
    }),
  );

  return server;
}
