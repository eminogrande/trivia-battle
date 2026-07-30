#!/usr/bin/env node
// MCP entrypoint. Defaults to stdio; pass --http for the streamable HTTP transport.
import { register } from 'node:module';
register('tsx/esm', import.meta.url);
const { runMcp } = await import('../src/mcp/main.ts');
await runMcp({ transport: process.argv.includes('--http') ? 'http' : 'stdio' });
