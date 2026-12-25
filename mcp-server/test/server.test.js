// End-to-end tests: real MCP client ↔ MCP server ↔ HTTP mock of the app's control endpoint.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createServer } from '../src/server.js';
import { createAppClient, resolveConnection } from '../src/appClient.js';

const TOKEN = 'test-token';
let http;
let baseUrl;
let dir;
const device = { files: new Set(), connected: true };
const requests = [];

// Mirrors ControlServer.swift's contract.
function mockApp(req, res) {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    const reply = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const fail = (status, code, message) => reply(status, { ok: false, error: { code, message } });

    if (req.headers.authorization !== `Bearer ${TOKEN}`) return fail(401, 'unauthorized', 'Missing or invalid bearer token.');
    if (req.url === '/v1/status' && req.method === 'GET') {
      return reply(200, {
        ok: true, apiVersion: 1, appVersion: '2.3.3', ready: true,
        device: { connected: device.connected, deviceName: 'Pixel 9', deviceSerial: 'ABC123', connectionType: 'USB', currentPath: '/sdcard/Download' },
      });
    }
    if (req.url === '/v1/rename' && req.method === 'POST') {
      const { path, newName } = JSON.parse(body);
      if (!device.connected) return fail(409, 'device_not_connected', 'No Android device is connected.');
      const parent = path.slice(0, path.lastIndexOf('/'));
      const newPath = `${parent}/${newName}`;
      if (path === newPath) return reply(200, { ok: true, oldPath: path, newPath });
      if (device.files.has(newPath)) return fail(409, 'already_exists', `"${newName}" already exists in this folder. Choose a different name.`);
      if (!device.files.has(path)) return fail(422, 'rename_failed', `Cannot rename '${path.split('/').pop()}': File not found`);
      device.files.delete(path);
      device.files.add(newPath);
      return reply(200, { ok: true, oldPath: path, newPath });
    }
    return fail(404, 'not_found', 'Unknown route.');
  });
}

before(async () => {
  http = createHttpServer(mockApp);
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${http.address().port}`;
  dir = await mkdtemp(join(tmpdir(), 'afs-mcp-'));
});

after(async () => {
  await new Promise((r) => http.close(r));
  await rm(dir, { recursive: true, force: true });
});

async function connect(env) {
  const server = createServer(createAppClient({ env, timeoutMs: 5000 }));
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

test('lists rename_file and get_status with schemas', async () => {
  const client = await connect(await discoveryEnv({ url: baseUrl, token: TOKEN }));
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['get_status', 'rename_file']);
  const rename = tools.find((t) => t.name === 'rename_file');
  assert.deepEqual(rename.inputSchema.required.sort(), ['new_name', 'path']);
  assert.equal(rename.annotations.readOnlyHint, false);
});

test('rename_file renames via the app and returns structured output', async () => {
  device.files = new Set(['/sdcard/Download/a.txt']);
  const client = await connect(await discoveryEnv({ url: baseUrl, token: TOKEN }));
  const r = await client.callTool({ name: 'rename_file', arguments: { path: '/sdcard/Download/a.txt', new_name: 'b.txt' } });
  assert.equal(r.isError, undefined);
  assert.deepEqual(r.structuredContent, { oldPath: '/sdcard/Download/a.txt', newPath: '/sdcard/Download/b.txt' });
  assert.match(r.content[0].text, /Renamed .*a\.txt → .*b\.txt/);
  assert.ok(device.files.has('/sdcard/Download/b.txt'));
  const last = requests.at(-1);
  assert.equal(last.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(last.body), { path: '/sdcard/Download/a.txt', newName: 'b.txt' });
});

test('rename_file reports a name conflict as a tool error', async () => {
  device.files = new Set(['/sdcard/a.txt', '/sdcard/b.txt']);
  const client = await connect(await discoveryEnv({ url: baseUrl, token: TOKEN }));
  const r = await client.callTool({ name: 'rename_file', arguments: { path: '/sdcard/a.txt', new_name: 'b.txt' } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /already exists/);
  assert.ok(device.files.has('/sdcard/a.txt'));
});

test('rename_file rejects a path-like new_name before calling the app', async () => {
  const before = requests.length;
  const client = await connect(await discoveryEnv({ url: baseUrl, token: TOKEN }));
  const r = await client.callTool({ name: 'rename_file', arguments: { path: '/sdcard/a.txt', new_name: '../x' } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not a path/);
  const r2 = await client.callTool({ name: 'rename_file', arguments: { path: 'sdcard/a.txt', new_name: 'x' } });
  assert.equal(r2.isError, true);
  assert.equal(requests.length, before);
});

test('rename_file surfaces "no device" from the app', async () => {
  device.connected = false;
  try {
    const client = await connect(await discoveryEnv({ url: baseUrl, token: TOKEN }));
    const r = await client.callTool({ name: 'rename_file', arguments: { path: '/sdcard/a.txt', new_name: 'x' } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /No Android device/);
  } finally {
    device.connected = true;
  }
});

test('get_status summarizes the device', async () => {
  const client = await connect(await discoveryEnv({ url: baseUrl, token: TOKEN }));
  const r = await client.callTool({ name: 'get_status', arguments: {} });
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /Pixel 9 via USB \(serial ABC123\)\. The app is showing \/sdcard\/Download/);
  assert.equal(r.structuredContent.device.currentPath, '/sdcard/Download');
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

test('stdio entrypoint works as an MCP server process', async () => {
  device.files = new Set(['/sdcard/c.txt']);
  const env = await discoveryEnv({ url: baseUrl, token: TOKEN });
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
