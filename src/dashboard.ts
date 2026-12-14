// Local web dashboard: settings (the settings file), live console output and console input.
//
// Security model (it can send console commands and holds the API key):
// - Listens on 127.0.0.1 only. A random access token is printed at start; the first visit with ?t=<token>
//   sets an HttpOnly SameSite=Strict cookie. Every API call needs that cookie.
// - The Host header must be 127.0.0.1/localhost on our port (blocks DNS rebinding). POSTs need a same-origin
//   Origin (or none) and a JSON body (blocks cross-site form posts).
// - The API key and the Discord webhooks are never sent to the browser: the form shows only whether they are set.
// - Console input goes through the same guardrails as send_command: checkCommand() (stop, restart, reload, op,
//   deop, ban, whitelist off and execute are refused), READ_ONLY makes the console view-only, and every
//   attempt is written to the audit log. Commands are typed by a person, so there is no confirm step or write cap.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { PteroClient } from './api.ts';
import { BACKUP_POLICIES, ConfigError, loadConfig, type Config, type ServerName } from './config.ts';
import { ConsoleStream, type ConsoleEvent, type OpenSocket } from './console-stream.ts';
import { dashboardPage } from './dashboard-page.ts';
import { AuditLog, checkCommand, GuardError } from './guards.ts';
import { sendDiscord, splitMessage, validateWebhook } from './notify.ts';
import { Panel } from './panel.ts';
import { mergedEnv, readSettings, SettingsSchema, writeSettings, type Settings } from './settings.ts';
import { NOTE_KINDS, Notes, NotesError, PRIORITIES } from './notes.ts';
import { dirname, join } from 'node:path';

export interface DashboardOptions {
  settingsPath: string;
  /** Audit log file, used when the settings/env do not name one (AUDIT_LOG). */
  defaultAuditPath: string;
  port?: number; // 0 = any free port (tests)
  token?: string;
  env?: NodeJS.ProcessEnv;
  openSocket?: OpenSocket;
  /** Extra Discord webhook hosts accepted (tests only). */
  webhookAllowHosts?: string[];
  /** The shared checklist file (default: $PTERO_MCP_NOTES, else notes.json next to the settings file). */
  notesPath?: string;
}

interface Runtime {
  cfg: Config;
  api: PteroClient;
  audit: AuditLog;
  servers: Partial<Record<ServerName, { id: string; panel: Panel; stream: ConsoleStream }>>;
}

const COOKIE = 'ptero_mcp_dash';
const MAX_BODY = 64 * 1024;

export async function startDashboard(opts: DashboardOptions): Promise<{ url: string; loginUrl: string; port: number; close: () => Promise<void> }> {
  const token = opts.token ?? randomBytes(24).toString('hex');
  const env = opts.env ?? process.env;
  let runtime: Runtime | undefined;
  let configError: string | undefined;
  let port = 0;
  const notes = new Notes(opts.notesPath ?? (env.PTERO_MCP_NOTES?.trim() || join(dirname(opts.settingsPath), 'notes.json')));

  function buildRuntime(): void {
    for (const s of Object.values(runtime?.servers ?? {})) s?.stream.stop();
    runtime = undefined;
    configError = undefined;
    try {
      const settings = readSettings(opts.settingsPath);
      const cfg = loadConfig(mergedEnv(settings, env));
      const hooks = [settings.updates?.discordWebhook, settings.updates?.publicWebhook].filter((w): w is string => !!w);
      const api = new PteroClient({ panelUrl: cfg.panelUrl, clientKey: cfg.clientKey, secrets: hooks });
      const audit = new AuditLog(cfg.auditLogPath ?? opts.defaultAuditPath, api.redact);
      const servers: Runtime['servers'] = {};
      for (const name of ['live', 'staging'] as const) {
        const id = cfg.servers[name];
        if (!id) continue;
        const panel = new Panel(api, id);
        const stream = new ConsoleStream(panel, { redact: api.redact, open: opts.openSocket });
        stream.start();
        servers[name] = { id, panel, stream };
      }
      runtime = { cfg, api, audit, servers };
    } catch (err) {
      configError = err instanceof Error ? err.message : String(err);
    }
  }
  buildRuntime();

  // ---- request guards ----

  const hostOk = (req: IncomingMessage) => {
    const h = String(req.headers.host ?? '').toLowerCase();
    return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
  };
  const sameToken = (t: string | undefined) => {
    if (!t) return false;
    const a = Buffer.from(t);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const cookieToken = (req: IncomingMessage) => {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]+)`).exec(String(req.headers.cookie ?? ''));
    return m?.[1];
  };
  const originOk = (req: IncomingMessage) => {
    const o = req.headers.origin;
    return o === undefined || o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;
  };

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const isText = typeof body === 'string';
    res.writeHead(status, {
      'content-type': isText ? 'text/html; charset=utf-8' : 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'",
      ...headers,
    });
    res.end(isText ? body : JSON.stringify(body));
  };

  const readJson = (req: IncomingMessage): Promise<any> =>
    new Promise((resolve, reject) => {
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return reject(new GuardError('Expected a JSON body.'));
      let size = 0;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) { reject(new GuardError('Request body too large.')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new GuardError('Invalid JSON.')); }
      });
      req.on('error', reject);
    });

  // ---- views of state (no secrets) ----

  function publicSettings() {
    let s: Settings = {};
    try { s = readSettings(opts.settingsPath); } catch { /* invalid file: show empty form plus the error */ }
    return {
      path: opts.settingsPath,
      panelUrl: s.panelUrl ?? '',
      clientKeySet: !!s.clientKey,
      liveServerId: s.liveServerId ?? '',
      stagingServerId: s.stagingServerId ?? '',
      readOnly: s.readOnly ?? true,
      maxWritesPerSession: s.maxWritesPerSession ?? 20,
      backupPolicy: s.backupPolicy ?? 'every-change',
      backupRotate: s.backupRotate ?? false,
      allowInsecureHttp: s.allowInsecureHttp ?? false,
      allowReadServerProperties: s.allowReadServerProperties ?? false,
      allowEditServerProperties: s.allowEditServerProperties ?? false,
      checkIntervalHours: s.updates?.checkIntervalHours ?? 0,
      discordWebhookSet: !!s.updates?.discordWebhook,
      publicWebhookSet: !!s.updates?.publicWebhook,
      dashboardPort: s.dashboard?.port ?? 8765,
      // Environment variables win over the file; say which ones are set (names only).
      envOverrides: ['PTERO_URL', 'PTERO_CLIENT_KEY', 'LIVE_SERVER_ID', 'STAGING_SERVER_ID', 'READ_ONLY', 'MAX_WRITES_PER_SESSION', 'BACKUP_POLICY', 'BACKUP_ROTATE', 'ALLOW_INSECURE_HTTP', 'ALLOW_READ_SERVER_PROPERTIES', 'ALLOW_EDIT_SERVER_PROPERTIES']
        .filter((k) => !!env[k]?.trim()),
    };
  }

  function stateView() {
    return {
      configured: !!runtime,
      configError,
      readOnly: runtime?.cfg.readOnly ?? true,
      servers: Object.fromEntries(Object.entries(runtime?.servers ?? {}).map(([n, s]) => [n, { id: s!.id, link: s!.stream.link, state: s!.stream.state, stats: s!.stream.lastStats ?? null }])),
      settings: publicSettings(),
    };
  }

  // ---- actions ----

  async function saveSettings(body: any): Promise<void> {
    let current: Settings = {};
    try { current = readSettings(opts.settingsPath); } catch { /* replace an invalid file */ }
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : undefined);
    const bool = (v: unknown, d: boolean | undefined) => (typeof v === 'boolean' ? v : d);
    const num = (v: unknown, d: number | undefined) => (v === '' || v === undefined || v === null ? d : Number(v));
    const next: Settings = { ...current };
    if (str(body.panelUrl) !== undefined) next.panelUrl = str(body.panelUrl) || undefined;
    // Secrets: blank keeps the stored value; "clear" flags remove it.
    if (str(body.clientKey)) {
      if (!/^ptlc_[A-Za-z0-9]+$/.test(str(body.clientKey)!)) throw new GuardError('The API key must be a Client API key (starts with ptlc_).');
      next.clientKey = str(body.clientKey);
    }
    if (body.clearClientKey === true) delete next.clientKey;
    if (str(body.liveServerId) !== undefined) next.liveServerId = str(body.liveServerId) || undefined;
    if (str(body.stagingServerId) !== undefined) next.stagingServerId = str(body.stagingServerId) || undefined;
    next.readOnly = bool(body.readOnly, current.readOnly);
    const mw = typeof body.maxWritesPerSession === 'string' ? body.maxWritesPerSession.trim() : body.maxWritesPerSession;
    next.maxWritesPerSession = typeof mw === 'string' && mw.toLowerCase() === 'unlimited' ? 'unlimited'
      : mw === '' || mw === undefined || mw === null ? current.maxWritesPerSession : Number(mw);
    if (body.backupPolicy !== undefined) {
      if (!(BACKUP_POLICIES as readonly unknown[]).includes(body.backupPolicy)) throw new GuardError(`Forced backups must be one of: ${BACKUP_POLICIES.join(', ')}.`);
      next.backupPolicy = body.backupPolicy;
    }
    next.backupRotate = bool(body.backupRotate, current.backupRotate);
    next.allowInsecureHttp = bool(body.allowInsecureHttp, current.allowInsecureHttp);
    next.allowReadServerProperties = bool(body.allowReadServerProperties, current.allowReadServerProperties);
    next.allowEditServerProperties = bool(body.allowEditServerProperties, current.allowEditServerProperties);
    const updates = { ...(current.updates ?? {}) };
    updates.checkIntervalHours = num(body.checkIntervalHours, updates.checkIntervalHours);
    // A saved webhook is locked: remove it (clear flag) before a different one can be saved.
    for (const [key, clear] of [['discordWebhook', 'clearDiscordWebhook'], ['publicWebhook', 'clearPublicWebhook']] as const) {
      if (body[clear] === true) delete updates[key];
      const v = str(body[key]);
      if (!v) continue;
      validateWebhook(v, opts.webhookAllowHosts);
      if (updates[key] && updates[key] !== v) throw new GuardError('A webhook is already loaded for that channel. Remove it first, then add the new one.');
      updates[key] = v;
    }
    if (updates.publicWebhook && updates.publicWebhook === updates.discordWebhook) throw new GuardError('The public and staff webhooks must be different, so automatic reports never reach the public channel.');
    next.updates = updates;
    const p = num(body.dashboardPort, current.dashboard?.port);
    next.dashboard = p === undefined ? current.dashboard : { ...(current.dashboard ?? {}), port: p };

    const parsed = SettingsSchema.safeParse(next);
    if (!parsed.success) throw new GuardError(`Invalid settings: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    // Check the result loads as a full config before writing (unless the required values are still missing).
    try {
      loadConfig(mergedEnv(parsed.data, {}));
    } catch (err) {
      if (err instanceof ConfigError && !/Missing required/.test(err.message)) throw new GuardError(err.message);
    }
    writeSettings(parsed.data, opts.settingsPath);
    buildRuntime();
  }

  /** A person typed this post in the dashboard, so there is no confirm step; it is audited as dashboard_post. */
  async function postUpdate(body: any): Promise<number> {
    const channel = body.channel === 'public' ? 'public' : 'dev';
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) throw new GuardError('Write a message first.');
    if (message.length > 8000) throw new GuardError('Messages are limited to 8000 characters.');
    const s = readSettings(opts.settingsPath);
    const hook = channel === 'public' ? s.updates?.publicWebhook : s.updates?.discordWebhook;
    if (!hook) throw new GuardError(`No ${channel} webhook is saved (Settings → Discord).`);
    const parts = splitMessage(message);
    const base = { tool: 'dashboard_post', server: 'discord', serverId: channel, args: { channel, chars: message.length } };
    runtime?.audit.write({ ...base, outcome: 'attempted' });
    try {
      for (const p of parts) await sendDiscord(hook, p, { allowHosts: opts.webhookAllowHosts, username: channel === 'public' ? null : 'ptero-mcp' });
    } catch (err) {
      runtime?.audit.write({ ...base, outcome: 'failed', detail: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    runtime?.audit.write({ ...base, outcome: 'completed', detail: `${parts.length} message(s)` });
    return parts.length;
  }

  async function sendCommand(body: any): Promise<string> {
    if (!runtime) throw new GuardError(`Not configured: ${configError ?? 'open Settings first.'}`);
    const name: ServerName = body.server === 'staging' ? 'staging' : 'live';
    const target = runtime.servers[name];
    if (!target) throw new GuardError(`No ${name} server is configured.`);
    const base = { tool: 'dashboard_command', server: name, serverId: target.id, args: { command: String(body.command ?? '') } };
    runtime.audit.write({ ...base, outcome: 'attempted' });
    try {
      if (runtime.cfg.readOnly) throw new GuardError('Refused: READ_ONLY is on, so the console is view-only. Turn it off in Settings to send commands.');
      const cmd = checkCommand(String(body.command ?? ''));
      await target.panel.sendCommand(cmd);
      runtime.audit.write({ ...base, outcome: 'completed' });
      return cmd;
    } catch (err) {
      runtime.audit.write({ ...base, outcome: err instanceof GuardError ? 'refused' : 'failed', detail: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  async function testConnection(): Promise<unknown> {
    if (!runtime) throw new GuardError(`Not configured: ${configError ?? 'save the settings first.'}`);
    const out: Record<string, unknown> = {};
    for (const [name, s] of Object.entries(runtime.servers)) {
      try {
        const d = await s!.panel.details();
        out[name] = { ok: true, name: d.name };
      } catch (err) {
        out[name] = { ok: false, error: runtime.api.redact(err instanceof Error ? err.message : String(err)) };
      }
    }
    return out;
  }

  // ---- shared checklist (the owner's side; Claude uses the notes_* tools) ----

  function notesChange(body: any): void {
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const kind = NOTE_KINDS.find((k) => k === body?.kind);
    const priority = PRIORITIES.find((p) => p === body?.priority);
    const id = str(body?.id) ?? '';
    switch (body?.op) {
      case 'add':
        notes.add({ text: str(body.text) ?? '', details: str(body.details), section: str(body.section), kind, priority }, 'owner');
        return;
      case 'update': {
        const patch: Parameters<Notes['update']>[1] = {};
        if (str(body.text) !== undefined) patch.text = str(body.text);
        if (str(body.details) !== undefined) patch.details = str(body.details);
        if (str(body.section) !== undefined) patch.section = str(body.section);
        if (typeof body.done === 'boolean') patch.done = body.done;
        if (typeof body.archived === 'boolean') patch.archived = body.archived;
        if (kind) patch.kind = kind;
        if (priority) patch.priority = priority;
        notes.update(id, patch, 'owner');
        return;
      }
      case 'delete':
        notes.remove(id);
        return;
      default:
        throw new NotesError('Unknown notes operation.');
    }
  }

  // ---- server ----

  const server: Server = createServer(async (req, res) => {
    try {
      if (!hostOk(req)) return send(res, 421, { error: 'Wrong Host header.' });
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);

      if (req.method === 'GET' && url.pathname === '/') {
        if (sameToken(url.searchParams.get('t') ?? undefined)) {
          return send(res, 303, '', { location: '/', 'set-cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/` });
        }
        if (!sameToken(cookieToken(req))) {
          return send(res, 401, '<!doctype html><meta charset="utf-8"><title>ptero-mcp</title><body style="font-family:system-ui;background:#111;color:#ddd;padding:2rem">Open the link printed in the terminal where you started <code>ptero-mcp-dashboard</code> (it includes the access token).</body>');
        }
        return send(res, 200, dashboardPage());
      }

      if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found.' });
      if (!sameToken(cookieToken(req))) return send(res, 401, { error: 'Not signed in. Open the link printed in the terminal.' });

      if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, stateView());
      if (req.method === 'GET' && url.pathname === '/api/notes') return send(res, 200, { path: notes.path, items: notes.read() });

      if (req.method === 'GET' && url.pathname === '/api/events') {
        const name: ServerName = url.searchParams.get('server') === 'staging' ? 'staging' : 'live';
        const s = runtime?.servers[name];
        if (!s) return send(res, 404, { error: `No ${name} server is configured.` });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-content-type-options': 'nosniff' });
        const write = (e: ConsoleEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`);
        write({ type: 'reset' });
        for (const line of s.stream.history()) write({ type: 'line', line });
        write({ type: 'link', status: s.stream.link });
        if (s.stream.lastStats) write({ type: 'stats', stats: s.stream.lastStats });
        const off = s.stream.subscribe(write);
        const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
        req.on('close', () => { off(); clearInterval(ping); });
        return;
      }

      if (req.method === 'POST') {
        if (!originOk(req)) return send(res, 403, { error: 'Cross-origin request refused.' });
        const body = await readJson(req);
        if (url.pathname === '/api/command') return send(res, 200, { ok: true, sent: await sendCommand(body) });
        if (url.pathname === '/api/settings') { await saveSettings(body); return send(res, 200, { ok: true, state: stateView() }); }
        if (url.pathname === '/api/post') return send(res, 200, { ok: true, parts: await postUpdate(body) });
        if (url.pathname === '/api/test') return send(res, 200, { ok: true, result: await testConnection() });
        if (url.pathname === '/api/notes') { notesChange(body); return send(res, 200, { ok: true, path: notes.path, items: notes.read() }); }
      }
      return send(res, 404, { error: 'Not found.' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const safe = runtime ? runtime.api.redact(msg) : msg;
      send(res, err instanceof GuardError || err instanceof NotesError ? 400 : 500, { error: safe });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 8765, '127.0.0.1', () => resolve());
  });
  port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/`;
  return {
    url,
    loginUrl: `${url}?t=${token}`,
    port,
    close: async () => {
      for (const s of Object.values(runtime?.servers ?? {})) s?.stream.stop();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
