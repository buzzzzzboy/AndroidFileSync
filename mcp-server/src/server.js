import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AppError } from './appClient.js';

export const SERVER_NAME = 'androidfilesync';
export const SERVER_VERSION = '0.1.0';

function errorResult(err) {
  const message = err instanceof AppError ? err.message : `Unexpected error: ${err?.message ?? err}`;
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/**
 * Builds the MCP server. `app` is the client from createAppClient() (injectable for tests).
 */
export function createServer(app) {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'Controls the AndroidFileSync desktop app on this Mac, which manages files on a connected ' +
        'Android device over ADB. Paths are absolute paths on the Android device (e.g. ' +
        '/sdcard/DCIM/Camera/IMG_0001.jpg), not Mac paths. Call get_status first to see whether a ' +
        'device is connected and which folder the app is showing.',
    },
  );

  server.registerTool(
    'get_status',
    {
      title: 'Get AndroidFileSync status',
      description:
        'Shows whether the AndroidFileSync app is reachable, which Android device is connected ' +
        '(name, serial, USB or WiFi) and the device folder currently open in the app.',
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
          })
          .nullable()
          .optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const s = await app.status();
        const d = s.device;
        const text = !s.ready
          ? `AndroidFileSync ${s.appVersion} is running, but its main window is not ready yet.`
          : d.connected
            ? `Connected to ${d.deviceName} via ${d.connectionType}` +
              (d.deviceSerial ? ` (serial ${d.deviceSerial})` : '') +
              `. The app is showing ${d.currentPath}.`
            : 'AndroidFileSync is running, but no Android device is connected.';
        const structuredContent = { appVersion: s.appVersion, ready: s.ready, device: d ?? null };
        return { content: [{ type: 'text', text }], structuredContent };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'rename_file',
    {
      title: 'Rename file or folder on the Android device',
      description:
        'Renames one file or folder on the connected Android device through the AndroidFileSync app; ' +
        'the app refreshes its file list afterwards. The item stays in the same folder: new_name is ' +
        'just the new name (no "/"). Fails without changing anything if an item with that name ' +
        'already exists.',
      inputSchema: {
        path: z
          .string()
          .min(2)
          .startsWith('/', 'path must be an absolute path on the Android device')
          .describe('Absolute path of the existing item on the device, e.g. /sdcard/Download/report.pdf'),
        new_name: z
          .string()
          .min(1)
          .max(255)
          .refine((v) => !v.includes('/'), 'new_name must be a name, not a path (no "/")')
          .refine((v) => v.trim() !== '.' && v.trim() !== '..', 'new_name cannot be "." or ".."')
          .describe('New name for the item, including any extension, e.g. report-2026.pdf'),
      },
      outputSchema: {
        oldPath: z.string(),
        newPath: z.string(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ path, new_name }) => {
      try {
        const r = await app.rename(path, new_name);
        const text =
          r.oldPath === r.newPath
            ? `Nothing to do: ${r.oldPath} already has that name.`
            : `Renamed ${r.oldPath} → ${r.newPath}`;
        return {
          content: [{ type: 'text', text }],
          structuredContent: { oldPath: r.oldPath, newPath: r.newPath },
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
