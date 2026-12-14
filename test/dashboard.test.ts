// Dashboard: access token and Host/Origin checks, settings never leak secrets, console input guardrails + audit,
// console output streamed over SSE from a (fake) Wings websocket.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { SocketLike } from '../src/console-stream.ts';
import { startDashboard } from '../src/dashboard.ts';
import { Notes } from '../src/notes.ts';
import { request } from 'node:http';
import { KEY, mockServer, startMockPanel } from './mock-panel.ts';

/** A fake Wings socket: authenticates, then the test pushes console lines through `emit`. */
function fakeWings() {
  const sockets: { emit: (event: string, ...args: unknown[]) => void; sent: string[] }[] = [];
  const open = (): SocketLike => {
    const handlers: Record<string, ((e: any) => void)[]> = {};
    const sent: string[] = [];
    const emit = (event: string, ...args: unknown[]) => handlers.message?.forEach((h) => h({ data: JSON.stringify({ event, args }) }));
    sockets.push({ emit, sent });
    const ws: SocketLike = {
      send: (d) => {
        sent.push(d);
        if (JSON.parse(d).event === 'auth') setTimeout(() => emit('auth success'), 1);
      },
      close: () => undefined,
      addEventListener: (ev, fn) => { (handlers[ev] ??= []).push(fn); },
    };
    setTimeout(() => handlers.open?.forEach((h) => h({})), 1);
    return ws;
  };
  return { open, sockets };
}

async function setup(settings: Record<string, unknown>) {
  const live = mockServer('L', 'Paper', {});
  const mock = await startMockPanel({ servers: { live0001: live } });
  const dir = mkdtempSync(join(tmpdir(), 'ptero-dash-'));
  const settingsPath = join(dir, 'config.json');
  const auditPath = join(dir, 'audit.jsonl');
  writeFileSync(settingsPath, JSON.stringify({ panelUrl: mock.url, clientKey: KEY, liveServerId: 'live0001', allowInsecureHttp: true, ...settings }));
  const wings = fakeWings();
  const dash = await startDashboard({ settingsPath, defaultAuditPath: auditPath, port: 0, token: 'ab'.repeat(24), env: {}, openSocket: wings.open, webhookAllowHosts: [mock.host] });
  const cookie = `ptero_mcp_dash=${'ab'.repeat(24)}`;
  const req = (path: string, init: RequestInit & { noCookie?: boolean } = {}) =>
    fetch(dash.url.replace(/\/$/, '') + path, { ...init, redirect: 'manual', headers: { ...(init.noCookie ? {} : { cookie }), ...(init.headers as Record<string, string>) } });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    req(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const audit = () => { try { return readFileSync(auditPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  return { mock, live, dash, req, post, audit, settingsPath, wings, close: async () => { await dash.close(); await mock.close(); } };
}

test('dashboard: token login sets a cookie; API needs it; wrong Host and cross-origin POSTs are refused', async () => {
  const h = await setup({ readOnly: false });
  try {
    assert.equal((await h.req('/', { noCookie: true })).status, 401);
    const login = await h.req(`/?t=${'ab'.repeat(24)}`, { noCookie: true });
    assert.equal(login.status, 303);
    assert.match(login.headers.get('set-cookie') ?? '', /HttpOnly; SameSite=Strict/);
    assert.equal((await h.req('/?t=wrong', { noCookie: true })).status, 401);
    assert.equal((await h.req('/api/state', { noCookie: true })).status, 401);
    assert.equal((await h.req('/')).status, 200);
    // fetch() cannot set Host, so use node:http for the DNS-rebinding check.
    const status = await new Promise<number>((resolve, reject) => {
      const r = request(h.dash.url + 'api/state', { headers: { host: 'evil.example', cookie: `ptero_mcp_dash=${'ab'.repeat(24)}` } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on('error', reject);
      r.end();
    });
    assert.equal(status, 421);
    assert.equal((await h.post('/api/command', { command: 'list' }, { origin: 'https://evil.example' })).status, 403);
    // A form post (not JSON) is refused.
    const form = await h.req('/api/command', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'command=list' });
    assert.equal(form.status, 400);
  } finally {
    await h.close();
  }
});

test('dashboard: settings never return secrets; blank keeps them; bad values are refused', async () => {
  const h = await setup({ updates: { discordWebhook: 'https://discord.com/api/webhooks/1/secret-hook' } });
  try {
    const state = await (await h.req('/api/state')).text();
    assert.ok(!state.includes(KEY) && !state.includes('secret-hook'), 'state must not contain secrets');
    assert.match(state, /"clientKeySet":true/);

    const ok = await h.post('/api/settings', { liveServerId: 'live0001', clientKey: '', discordWebhook: '', readOnly: false, maxWritesPerSession: 30 });
    assert.equal(ok.status, 200, await ok.clone().text());
    const saved = JSON.parse(readFileSync(h.settingsPath, 'utf8'));
    assert.equal(saved.clientKey, KEY);
    assert.equal(saved.updates.discordWebhook, 'https://discord.com/api/webhooks/1/secret-hook');
    assert.equal(saved.maxWritesPerSession, 30);
    assert.equal(saved.readOnly, false);

    assert.equal((await h.post('/api/settings', { maxWritesPerSession: 'Unlimited' })).status, 200);
    assert.equal(JSON.parse(readFileSync(h.settingsPath, 'utf8')).maxWritesPerSession, 'unlimited');
    assert.notEqual((await h.post('/api/settings', { maxWritesPerSession: 'lots' })).status, 200);
    assert.notEqual((await h.post('/api/settings', { maxWritesPerSession: '501' })).status, 200);
    assert.equal(JSON.parse(readFileSync(h.settingsPath, 'utf8')).maxWritesPerSession, 'unlimited', 'refused saves change nothing');
    assert.equal((await h.post('/api/settings', { backupPolicy: 'once-per-session', backupRotate: true })).status, 200);
    const bp = JSON.parse(readFileSync(h.settingsPath, 'utf8'));
    assert.equal(bp.backupPolicy, 'once-per-session');
    assert.equal(bp.backupRotate, true);
    assert.notEqual((await h.post('/api/settings', { backupPolicy: 'sometimes' })).status, 200);
    assert.equal(JSON.parse(readFileSync(h.settingsPath, 'utf8')).backupPolicy, 'once-per-session', 'refused saves change nothing');

    assert.match(await (await h.post('/api/settings', { clientKey: 'not-a-key' })).text(), /ptlc_/);
    assert.match(await (await h.post('/api/settings', { discordWebhook: 'https://example.com/hook' })).text(), /discord\.com\/api\/webhooks/);
    assert.equal(JSON.parse(readFileSync(h.settingsPath, 'utf8')).clientKey, KEY, 'refused saves change nothing');
  } finally {
    await h.close();
  }
});

test('dashboard: console input uses the command blocklist, respects READ_ONLY, and is audited', async () => {
  const h = await setup({ readOnly: false });
  try {
    const sent = await h.post('/api/command', { command: '/say hi' });
    assert.equal(sent.status, 200);
    assert.deepEqual(h.live.commands, ['say hi']);
    const stop = await h.post('/api/command', { command: 'minecraft:stop' });
    assert.equal(stop.status, 400);
    assert.match(await stop.text(), /blocked/);
    assert.deepEqual(h.live.commands, ['say hi']);
    const outcomes = h.audit().filter((e) => e.tool === 'dashboard_command').map((e) => e.outcome);
    assert.deepEqual(outcomes, ['attempted', 'completed', 'attempted', 'refused']);

    await h.post('/api/settings', { readOnly: true });
    const ro = await h.post('/api/command', { command: 'say again' });
    assert.equal(ro.status, 400);
    assert.match(await ro.text(), /READ_ONLY/);
    assert.deepEqual(h.live.commands, ['say hi']);
  } finally {
    await h.close();
  }
});

test('dashboard: console output streams over SSE, prompt noise stripped and the API key redacted', async () => {
  const h = await setup({});
  try {
    await new Promise((r) => setTimeout(r, 50)); // let the fake socket authenticate
    const ws = h.wings.sockets.at(-1)!;
    assert.ok(ws.sent.some((d) => JSON.parse(d).event === 'auth'));
    ws.emit('console output', `>....\u001b=>....[12:00:00 INFO]: Done (3.2s)! leaked ${KEY}`);
    ws.emit('stats', JSON.stringify({ cpu_absolute: 12.5, memory_bytes: 1048576, memory_limit_bytes: 0, disk_bytes: 0, uptime: 1000, state: 'running' }));

    const ac = new AbortController();
    const res = await h.req('/api/events?server=live', { signal: ac.signal });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const reader = res.body!.getReader();
    let text = '';
    while (!text.includes('"stats"')) text += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    assert.match(text, /"line":"\[12:00:00 INFO\]: Done \(3\.2s\)! leaked /);
    assert.ok(!text.includes(KEY), 'API key must be redacted from console output');
    assert.ok(!text.includes('>....'), 'prompt noise stripped');
  } finally {
    await h.close();
  }
});

test('dashboard: public and staff webhooks are separate secrets; Post update sends to the chosen one and is audited', async () => {
  const h = await setup({ readOnly: false });
  try {
    const dev = `${h.mock.url}/api/webhooks/1/dev-secret`;
    const pub = `${h.mock.url}/api/webhooks/2/public-secret`;
    // Nothing saved yet: posting is refused.
    assert.match(await (await h.post('/api/post', { channel: 'public', message: 'hi' })).text(), /No public webhook/);
    assert.equal((await h.post('/api/settings', { discordWebhook: dev, publicWebhook: pub })).status, 200);
    const state = await (await h.req('/api/state')).text();
    assert.ok(!state.includes('dev-secret') && !state.includes('public-secret'));
    assert.match(state, /"publicWebhookSet":true/);
    // The same URL for both is refused, so automatic reports can never land in the public channel.
    assert.notEqual((await h.post('/api/settings', { publicWebhook: dev })).status, 200);

    const r = await h.post('/api/post', { channel: 'public', message: 'Lamps are live!' });
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal(h.mock.webhookCalls.length, 1);
    assert.match(h.mock.webhookCalls[0]!.path, /\/2\//);
    assert.equal(h.mock.webhookCalls[0]!.body.content, 'Lamps are live!');
    assert.equal((await h.post('/api/post', { channel: 'dev', message: '   ' })).status, 400);
    assert.ok(h.audit().some((e) => e.tool === 'dashboard_post' && e.outcome === 'completed' && e.serverId === 'public'));

    assert.equal((await h.post('/api/settings', { clearPublicWebhook: true })).status, 200);
    assert.equal(JSON.parse(readFileSync(h.settingsPath, 'utf8')).updates.publicWebhook, undefined);
  } finally {
    await h.close();
  }
});

test('dashboard: a loaded webhook must be removed before a different one is saved', async () => {
  const h = await setup({ readOnly: false, updates: { discordWebhook: 'https://discord.com/api/webhooks/1/old-hook' } });
  try {
    const refused = await h.post('/api/settings', { discordWebhook: 'https://discord.com/api/webhooks/2/new-hook' });
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /Remove it first/);
    assert.equal(JSON.parse(readFileSync(h.settingsPath, 'utf8')).updates.discordWebhook, 'https://discord.com/api/webhooks/1/old-hook');
    // Re-sending the same URL and saving other settings with the field blank both still work.
    assert.equal((await h.post('/api/settings', { discordWebhook: 'https://discord.com/api/webhooks/1/old-hook' })).status, 200);
    assert.equal((await h.post('/api/settings', { discordWebhook: '', readOnly: false })).status, 200);
    assert.equal((await h.post('/api/settings', { clearDiscordWebhook: true })).status, 200);
    assert.equal((await h.post('/api/settings', { discordWebhook: 'https://discord.com/api/webhooks/2/new-hook' })).status, 200);
    assert.equal(JSON.parse(readFileSync(h.settingsPath, 'utf8')).updates.discordWebhook, 'https://discord.com/api/webhooks/2/new-hook');
  } finally {
    await h.close();
  }
});

test('dashboard: Notes tab shares the checklist file with the MCP tools; owner can delete, needs the cookie and same origin', async () => {
  const h = await setup({ readOnly: true });
  try {
    assert.equal((await h.req('/api/notes', { noCookie: true })).status, 401);
    assert.equal((await h.post('/api/notes', { op: 'add', text: 'x' }, { origin: 'https://evil.example' })).status, 403);
    const empty = await (await h.req('/api/notes')).json();
    assert.equal(empty.path, join(dirname(h.settingsPath), 'notes.json'));
    assert.deepEqual(empty.items, []);

    let r = await (await h.post('/api/notes', { op: 'add', text: 'Bedrock test', section: 'Public beta', priority: 'high' })).json();
    assert.equal(r.items[0].createdBy, 'owner');
    // what Claude's notes_* tools would see: the same file
    const claudeSide = new Notes(empty.path);
    claudeSide.update('n1', { done: true }, 'claude');
    r = await (await h.req('/api/notes')).json();
    assert.equal(r.items[0].done, true);
    assert.equal(r.items[0].updatedBy, 'claude');

    r = await (await h.post('/api/notes', { op: 'update', id: 'n1', done: false, details: 'Geyser custom items' })).json();
    assert.equal(r.items[0].done, false);
    assert.equal(r.items[0].details, 'Geyser custom items');
    const bad = await h.post('/api/notes', { op: 'add', text: '' });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /must not be empty/);
    r = await (await h.post('/api/notes', { op: 'delete', id: 'n1' })).json();
    assert.deepEqual(r.items, []);
  } finally {
    await h.close();
  }
});
