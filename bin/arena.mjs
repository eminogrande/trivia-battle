#!/usr/bin/env node
// Thin launcher so `arena` works from a checkout without a build step.
import { register } from 'node:module';
register('tsx/esm', import.meta.url);
await import('../src/cli/index.ts');
