// End-to-end tests: real MCP client ↔ MCP server ↔ HTTP mock of the app's control endpoint.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from '../src/server.js';
import { createAppClient, resolveConnection } from '../src/appClient.js';
import { createMockApp, TOKEN } from './mockApp.js';

const mock = createMockApp();
const device = mock.state;
let baseUrl;
let dir;
let env;

before(async () => {
  baseUrl = await mock.listen();
  dir = await mkdtemp(join(tmpdir(), 'afs-mcp-'));
  env = await discoveryEnv({ url: baseUrl, token: TOKEN });
});

after(async () => {
  await mock.close();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => device.reset());

async function connect(e = env) {
  const server = createServer(createAppClient({ env: e, timeoutMs: 5000 }));
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

async function discoveryEnv(content) {
  const file = join(dir, `control-${Math.random()}.json`);
  await writeFile(file, typeof content === 'string' ? content : JSON.stringify(content));
  return { AFS_CONTROL_FILE: file };
}

async function call(name, args = {}) {
  const client = await connect();
  return client.callTool({ name, arguments: args });
}

const lastBody = () => JSON.parse(device.requests.at(-1).body);

// ── Tool list ───────────────────────────────────────────────────────────────

test('lists all tools with annotations', async () => {
  const { tools } = await (await connect()).listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'batch_rename', 'copy_items', 'create_folder', 'download_to_mac', 'get_selection', 'get_status',
    'get_transfer_status', 'list_files', 'list_trash', 'move_items', 'move_to_trash', 'open_folder',
    'rename_file', 'restore_from_trash', 'upload_from_mac',
  ]);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(byName.rename_file.inputSchema.required.sort(), ['new_name', 'path']);
  assert.equal(byName.list_files.annotations.readOnlyHint, true);
  assert.equal(byName.move_to_trash.annotations.destructiveHint, true);
  assert.equal(byName.batch_rename.inputSchema.properties.dry_run.default, true);
});

// ── Status & connection errors ──────────────────────────────────────────────

test('get_status summarizes the device', async () => {
  device.selection = [];
  const r = await call('get_status');
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /Pixel 9 via USB \(serial ABC123\)\. The app is showing \/sdcard\./);
  assert.equal(r.structuredContent.device.currentPath, '/sdcard');
});

test('missing discovery file explains how to enable control', async () => {
  const client = await connect({ AFS_CONTROL_FILE: join(dir, 'nope.json') });
  const r = await client.callTool({ name: 'get_status', arguments: {} });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Allow MCP Control/);
});

test('wrong token is reported as a restart hint', async () => {
  const client = await connect(await discoveryEnv({ url: baseUrl, token: 'stale' }));
  const r = await client.callTool({ name: 'get_status', arguments: {} });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /restarted/);
});

test('app not listening (stale discovery file) is reported clearly', async () => {
  const client = await connect(await discoveryEnv({ url: 'http://127.0.0.1:1', token: TOKEN }));
  const r = await client.callTool({ name: 'get_status', arguments: {} });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Cannot reach AndroidFileSync/);
});

test('resolveConnection: env overrides, port-only files, invalid files', async () => {
  assert.deepEqual(await resolveConnection({ AFS_CONTROL_URL: 'http://x:1/', AFS_CONTROL_TOKEN: 't' }), { url: 'http://x:1', token: 't' });
  assert.deepEqual(await resolveConnection(await discoveryEnv({ port: 5555, token: 't' })), { url: 'http://127.0.0.1:5555', token: 't' });
  await assert.rejects(resolveConnection(await discoveryEnv('not json')), /not valid JSON/);
  await assert.rejects(resolveConnection(await discoveryEnv({ port: 1 })), /missing url\/token/);
});

// ── Browse ──────────────────────────────────────────────────────────────────

test('list_files lists folders first, filters by pattern and pages', async () => {
  device.reset({ '/sdcard/b.jpg': {}, '/sdcard/a.JPG': {}, '/sdcard/c.txt': {}, '/sdcard/Sub/x': {}, '/sdcard/.hidden': {} });
  let r = await call('list_files', { path: '/sdcard' });
  assert.match(r.content[0].text, /^\/sdcard: 4 item\(s\) \(1 folder\(s\), 3 file\(s\)\)/);
  assert.match(r.content[0].text, /📁 Sub\/\n {3}a\.JPG/);
  assert.doesNotMatch(r.content[0].text, /\.hidden/);

  r = await call('list_files', { path: '/sdcard', pattern: '*.jpg' });
  assert.deepEqual(r.structuredContent.entries.map((e) => e.name), ['a.JPG', 'b.jpg']);

  r = await call('list_files', { path: '/sdcard', limit: 2 });
  assert.equal(r.structuredContent.entries.length, 2);
  assert.match(r.content[0].text, /2 more; call again with offset 2/);

  r = await call('list_files', { path: '/sdcard', include_hidden: true });
  assert.equal(r.structuredContent.total, 5);
});

test('list_files reports a missing folder', async () => {
  const r = await call('list_files', { path: '/sdcard/nope' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /does not exist/);
});

test('open_folder and get_selection', async () => {
  device.reset({ '/sdcard/DCIM/a.jpg': {}, '/sdcard/DCIM/b.jpg': {} });
  let r = await call('open_folder', { path: '/sdcard/DCIM' });
  assert.equal(r.content[0].text, 'The app now shows /sdcard/DCIM.');
  assert.equal(device.currentPath, '/sdcard/DCIM');

  r = await call('get_selection');
  assert.match(r.content[0].text, /Nothing is selected/);
  device.selection = ['/sdcard/DCIM/a.jpg'];
  r = await call('get_selection');
  assert.match(r.content[0].text, /1 item\(s\) selected in \/sdcard\/DCIM:\n {3}a\.jpg/);
});

// ── Rename ──────────────────────────────────────────────────────────────────

test('rename_file renames via the app and returns structured output', async () => {
  device.reset({ '/sdcard/Download/a.txt': {} });
  const r = await call('rename_file', { path: '/sdcard/Download/a.txt', new_name: 'b.txt' });
  assert.equal(r.isError, undefined);
  assert.deepEqual(r.structuredContent, { oldPath: '/sdcard/Download/a.txt', newPath: '/sdcard/Download/b.txt' });
  assert.ok(device.fs.has('/sdcard/Download/b.txt'));
  assert.equal(device.requests.at(-1).headers['content-type'], 'application/json');
  assert.deepEqual(lastBody(), { path: '/sdcard/Download/a.txt', newName: 'b.txt' });
});

test('rename_file reports a name conflict and rejects path-like names locally', async () => {
  device.reset({ '/sdcard/a.txt': {}, '/sdcard/b.txt': {} });
  let r = await call('rename_file', { path: '/sdcard/a.txt', new_name: 'b.txt' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /already exists/);

  const before = device.requests.length;
  r = await call('rename_file', { path: '/sdcard/a.txt', new_name: '../x' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not a path/);
  r = await call('rename_file', { path: 'sdcard/a.txt', new_name: 'x' });
  assert.equal(r.isError, true);
  assert.equal(device.requests.length, before);
});

test('device errors are surfaced as tool errors', async () => {
  device.connected = false;
  const r = await call('rename_file', { path: '/sdcard/a.txt', new_name: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /No Android device/);
});

test('batch_rename previews by default and changes nothing', async () => {
  device.reset({ '/sdcard/P/b.jpeg': {}, '/sdcard/P/a.jpeg': {}, '/sdcard/P/notes.txt': {} });
  const before = device.requests.length;
  const r = await call('batch_rename', { folder: '/sdcard/P', pattern: '*.jpeg', template: 'Trip_{n}{ext}', extension: 'jpg' });
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /Preview: 2 item\(s\) would be renamed\. Nothing has been changed yet/);
  assert.match(r.content[0].text, /a\.jpeg → Trip_1\.jpg\n {2}b\.jpeg → Trip_2\.jpg/);
  assert.ok(device.fs.has('/sdcard/P/a.jpeg'));
  assert.ok(device.requests.slice(before).every((q) => q.url === '/v1/list'));
});

test('batch_rename applies with dry_run false', async () => {
  device.reset({ '/sdcard/P/IMG 1.jpg': {}, '/sdcard/P/IMG 2.jpg': {} });
  const r = await call('batch_rename', { folder: '/sdcard/P', find: ' ', replace: '_', dry_run: false });
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /Renamed 2 of 2 item\(s\)/);
  assert.ok(device.fs.has('/sdcard/P/IMG_1.jpg') && device.fs.has('/sdcard/P/IMG_2.jpg'));
  assert.deepEqual(lastBody(), {
    renames: [
      { path: '/sdcard/P/IMG 1.jpg', newName: 'IMG_1.jpg' },
      { path: '/sdcard/P/IMG 2.jpg', newName: 'IMG_2.jpg' },
    ],
  });
});

test('batch_rename refuses to apply when a name collides', async () => {
  device.reset({ '/sdcard/P/a.txt': {}, '/sdcard/P/b.txt': {}, '/sdcard/P/x.txt': {} });
  const before = device.requests.length;
  const r = await call('batch_rename', { paths: ['/sdcard/P/a.txt'], template: 'x{ext}', dry_run: false });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Cannot apply: 1 problem\(s\).*\n.*"x\.txt" already exists/s);
  assert.ok(device.requests.slice(before).every((q) => q.url === '/v1/list'));
});

test('batch_rename needs exactly one of folder / paths', async () => {
  const r = await call('batch_rename', { template: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /either folder/);
});

// ── File operations ─────────────────────────────────────────────────────────

test('create_folder creates and refuses duplicates', async () => {
  let r = await call('create_folder', { parent_path: '/sdcard', name: 'Trip' });
  assert.equal(r.content[0].text, 'Created /sdcard/Trip');
  r = await call('create_folder', { parent_path: '/sdcard', name: 'Trip' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /already exists/);
});

test('move_to_trash, list_trash and restore_from_trash round-trip', async () => {
  device.reset({ '/sdcard/a.txt': {}, '/sdcard/Dir/b.txt': {} });
  let r = await call('move_to_trash', { paths: ['/sdcard/a.txt', '/sdcard/Dir', '/sdcard/missing'] });
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /Moved 2 of 3 item\(s\) to the app's Trash/);
  assert.match(r.content[0].text, /Failed \(1\):\n {2}✗ \/sdcard\/missing/);
  assert.ok(!device.fs.has('/sdcard/a.txt'));

  r = await call('list_trash');
  assert.match(r.content[0].text, /2 item\(s\) in Trash:\n {2}\[ID-1\] \/sdcard\/a\.txt/);
  assert.match(r.content[0].text, /\[ID-2\] 📁 \/sdcard\/Dir/);

  r = await call('restore_from_trash', { ids: ['ID-2', 'ID-9'] });
  assert.match(r.content[0].text, /Restored 1 of 2 item\(s\)/);
  assert.ok(device.fs.has('/sdcard/Dir/b.txt'));
  assert.match(r.content[0].text, /ID-9: Not in the app's Trash/);
});

test('move_to_trash with nothing trashed is an error', async () => {
  const r = await call('move_to_trash', { paths: ['/sdcard/nope'] });
  assert.equal(r.isError, true);
});

test('copy_items and move_items honour on_conflict', async () => {
  device.reset({ '/sdcard/a.txt': {}, '/sdcard/b.txt': {}, '/sdcard/Docs/a.txt': {} });

  let r = await call('copy_items', { paths: ['/sdcard/a.txt', '/sdcard/b.txt'], destination: '/sdcard/Docs' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Already in \/sdcard\/Docs: a\.txt\. Nothing was copied/);
  assert.ok(!device.fs.has('/sdcard/Docs/b.txt'));
  assert.equal(lastBody().onConflict, 'fail');

  r = await call('copy_items', { paths: ['/sdcard/a.txt', '/sdcard/b.txt'], destination: '/sdcard/Docs', on_conflict: 'keep_both' });
  assert.match(r.content[0].text, /Copied 2 of 2 item\(s\)/);
  assert.ok(device.fs.has('/sdcard/Docs/a_copy.txt') && device.fs.has('/sdcard/a.txt'));

  r = await call('move_items', { paths: ['/sdcard/a.txt'], destination: '/sdcard/Docs', on_conflict: 'skip' });
  assert.match(r.content[0].text, /Moved 0 of 1 item\(s\).*Skipped \(1\):\n {2}\/sdcard\/a\.txt/s);

  r = await call('move_items', { paths: ['/sdcard/b.txt'], destination: '/sdcard/New' });
  assert.match(r.content[0].text, /Moved 1 of 1/);
  assert.ok(device.fs.has('/sdcard/New/b.txt') && !device.fs.has('/sdcard/b.txt'));
});

test('copy_items rejects an unknown on_conflict before calling the app', async () => {
  const before = device.requests.length;
  const r = await call('copy_items', { paths: ['/sdcard/a'], destination: '/sdcard/b', on_conflict: 'replace' });
  assert.equal(r.isError, true);
  assert.equal(device.requests.length, before);
});

// ── Transfers ───────────────────────────────────────────────────────────────

test('download_to_mac queues files and folders, honours on_conflict', async () => {
  device.reset({ '/sdcard/DCIM/Camera/1.jpg': { size: 2048 }, '/sdcard/DCIM/Camera/2.jpg': { size: 2048 }, '/sdcard/a.pdf': { size: 10 } });
  let r = await call('download_to_mac', { paths: ['/sdcard/DCIM/Camera', '/sdcard/a.pdf'], local_directory: '~/Downloads/Phone' });
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /Queued 3 file\(s\), 4\.0 KB, for download to ~\/Downloads\/Phone/);
  assert.deepEqual(lastBody(), { paths: ['/sdcard/DCIM/Camera', '/sdcard/a.pdf'], localDirectory: '~/Downloads/Phone', onConflict: 'fail' });

  device.macFiles.add('/Users/me/Downloads/Phone/a.pdf');
  r = await call('download_to_mac', { paths: ['/sdcard/a.pdf'], local_directory: '~/Downloads/Phone' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /already exist on the Mac/);

  r = await call('download_to_mac', { paths: ['/sdcard/a.pdf'], local_directory: '~/Downloads/Phone', on_conflict: 'skip' });
  assert.match(r.content[0].text, /Nothing was queued\.\nSkipped \(already on the Mac\) \(1\)/);
});

test('upload_from_mac and get_transfer_status', async () => {
  let r = await call('upload_from_mac', { local_paths: ['~/Desktop/a.pdf'], destination: '/sdcard/Download' });
  assert.match(r.content[0].text, /Queued 1 file\(s\), 1000 B, for upload to \/sdcard\/Download/);
  assert.deepEqual(lastBody(), { localPaths: ['~/Desktop/a.pdf'], destination: '/sdcard/Download', onConflict: 'fail' });

  device.downloads = [{ local: 'x', size: 1 }, { local: 'y', size: 1 }];
  r = await call('get_transfer_status');
  assert.equal(r.content[0].text, 'Downloads: 1 of 2 file(s) done\nUploads: idle');
});

// ── stdio ───────────────────────────────────────────────────────────────────

test('stdio entrypoint works as an MCP server process', async () => {
  device.reset({ '/sdcard/c.txt': {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL('../src/index.js', import.meta.url).pathname],
    env: { ...process.env, ...env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-test', version: '0' });
  await client.connect(transport);
  try {
    const r = await client.callTool({ name: 'rename_file', arguments: { path: '/sdcard/c.txt', new_name: 'd.txt' } });
    assert.equal(r.structuredContent.newPath, '/sdcard/d.txt');
  } finally {
    await client.close();
  }
});
