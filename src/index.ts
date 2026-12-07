#!/usr/bin/env node
// ptero-mcp: stdio MCP server entry point. stdout is the MCP channel; all logging goes to stderr.

import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { PteroClient } from './api.ts';
import { ConfigError, loadConfig } from './config.ts';
import { AuditLog, SessionLimits } from './guards.ts';
import { Marketplace } from './marketplace.ts';
import { mergedEnv, readSettings, type Settings } from './settings.ts';
import { registerTools } from './tools.ts';

const VERSION = '0.1.0';

let cfg: ReturnType<typeof loadConfig>;
let settings: Settings;
try {
  settings = readSettings();
  cfg = loadConfig(mergedEnv(settings));
} catch (err) {
  if (err instanceof ConfigError) {
    process.stderr.write(`ptero-mcp config error: ${err.message}\nSee README.md ("Setup") for the settings and the settings file.\n`);
    process.exit(1);
  }
  throw err;
}

const discordWebhook = settings.updates?.discordWebhook;
const publicWebhook = settings.updates?.publicWebhook;
const api = new PteroClient({ panelUrl: cfg.panelUrl, clientKey: cfg.clientKey, secrets: [discordWebhook, publicWebhook].filter((w): w is string => !!w) });
// Default audit log: <repo>/audit.jsonl (this file runs from <repo>/dist/src/index.js).
const auditPath = cfg.auditLogPath ?? fileURLToPath(new URL('../../audit.jsonl', import.meta.url));
const audit = new AuditLog(auditPath, api.redact);
const limits = new SessionLimits(cfg.maxWritesPerSession);

const server = new McpServer({ name: 'ptero-mcp', version: VERSION });
const tools = registerTools(server, { cfg, api, market: new Marketplace(), audit, limits, overrides: settings.updates?.overrides, discordWebhook, publicWebhook });

await server.connect(new StdioServerTransport());
process.stderr.write(
  `ptero-mcp ${VERSION} ready: ${cfg.readOnly ? 'READ-ONLY' : 'MAINTENANCE (write tools enabled)'}, ` +
    `staging ${cfg.servers.staging ? 'configured' : 'not configured'}, backups ${cfg.backupPolicy}, ${tools.length} tools, audit log ${auditPath}\n`,
);
