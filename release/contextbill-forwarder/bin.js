#!/usr/bin/env node
// The `contextbill` command. The code lives in @switchyardhq/switchyard.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const cli = createRequire(import.meta.url).resolve('@switchyardhq/switchyard/contextbill/dist/cli.js');
// ContextBill only runs as the entry point, so point argv at it.
process.argv[1] = cli;
await import(pathToFileURL(cli).href);
