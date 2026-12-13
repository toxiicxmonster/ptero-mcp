// Spin up the real tools against the mock panel through an in-memory MCP transport.

import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { PteroClient } from '../src/api.ts';
import { loadConfig } from '../src/config.ts';
import { AuditLog, SessionLimits } from '../src/guards.ts';
import { Marketplace } from '../src/marketplace.ts';
import type { Override } from '../src/settings.ts';
import { registerTools } from '../src/tools.ts';
import { Notes } from '../src/notes.ts';
import { KEY, startMockPanel, type MockOptions } from './mock-panel.ts';

export const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

export async function setup(opts: MockOptions & { staging?: boolean; readOnly?: boolean; maxWrites?: number | 'unlimited'; overrides?: Record<string, Override>; webhook?: boolean; publicWebhook?: boolean; allowServerProperties?: boolean; editServerProperties?: boolean; uploadDir?: string; online?: number; backupPolicy?: string; rotate?: boolean; bugReportsFile?: string }) {
  const mock = await startMockPanel(opts);
  const auditFile = join(mkdtempSync(join(tmpdir(), 'ptero-mcp-test-')), 'audit.jsonl');
  const cfg = loadConfig({
    PTERO_URL: mock.url,
    PTERO_CLIENT_KEY: KEY,
    LIVE_SERVER_ID: 'live0001',
    ...(opts.staging === false ? {} : { STAGING_SERVER_ID: 'stag0001' }),
    READ_ONLY: opts.readOnly ? 'true' : 'false',
    MAX_WRITES_PER_SESSION: String(opts.maxWrites ?? 20),
    ...(opts.allowServerProperties ? { ALLOW_READ_SERVER_PROPERTIES: 'true' } : {}),
    ...(opts.editServerProperties ? { ALLOW_EDIT_SERVER_PROPERTIES: 'true' } : {}),
    ...(opts.uploadDir ? { LOCAL_UPLOAD_DIR: opts.uploadDir } : {}),
    ...(opts.backupPolicy ? { BACKUP_POLICY: opts.backupPolicy } : {}),
    ...(opts.rotate ? { BACKUP_ROTATE: 'true' } : {}),
    ...(opts.bugReportsFile ? { BUG_REPORTS_FILE: opts.bugReportsFile } : {}),
  });
  const api = new PteroClient({ panelUrl: cfg.panelUrl, clientKey: cfg.clientKey, retries: 0, log: () => {} });
  const market = new Marketplace({ modrinthApi: `${mock.url}/modrinth/v2`, hangarApi: `${mock.url}/hangar/api/v1`, geysermcApi: `${mock.url}/geysermc/v2`, spigetApi: `${mock.url}/spiget/v2`, githubApi: `${mock.url}/github`, essentialsxCi: `${mock.url}/essx`, allowedDownloadHosts: [mock.host] });
  const server = new McpServer({ name: 'ptero-mcp-test', version: '0' });
  const limits = new SessionLimits(cfg.maxWritesPerSession);
  registerTools(server, {
    cfg, api, market, limits,
    audit: new AuditLog(auditFile, api.redact),
    ping: async () => ({ version: undefined, online: opts.online ?? 3, max: 20 }),
    announceStepMs: 1,
    backup: { pollMs: 5, timeoutMs: 2000 },
    consoleCollectMs: 10,
    overrides: opts.overrides,
    discordWebhook: opts.webhook ? `${mock.url}/api/webhooks/123/secret-webhook-token` : undefined,
    publicWebhook: opts.publicWebhook ? `${mock.url}/api/webhooks/456/public-webhook-token` : undefined,
    discordAllowHosts: [mock.host],
    notes: new Notes(join(dirname(auditFile), 'notes.json')), // never the owner's real notes file
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);

  return {
    mock,
    client,
    /** Call a tool; returns its text and isError flag. */
    async call(name: string, args: Record<string, unknown> = {}) {
      const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
      return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
    },
    audit(): { tool: string; outcome: string; server?: string; args?: any; detail?: string }[] {
      return existsSync(auditFile) ? readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    },
    auditRaw: () => (existsSync(auditFile) ? readFileSync(auditFile, 'utf8') : ''),
    notesPath: join(dirname(auditFile), 'notes.json'),
    async close() {
      await client.close();
      await mock.close();
    },
  };
}
