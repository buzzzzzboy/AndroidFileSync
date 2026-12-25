#!/usr/bin/env node
// AndroidFileSync MCP server (stdio). See ../README.md for setup.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createAppClient } from './appClient.js';
import { createServer } from './server.js';

const server = createServer(createAppClient());
await server.connect(new StdioServerTransport());
// stdout carries the MCP protocol; log only to stderr.
console.error('androidfilesync MCP server ready on stdio');
