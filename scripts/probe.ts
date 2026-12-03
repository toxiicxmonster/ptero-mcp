// Step 1 API discovery. Run: npm run probe   (reads .env if present)
//
// Calls every endpoint the planned tools need against the STAGING server, or against
// LIVE only when run with --live and no staging server is configured.
// Uses only read-only requests and prints status codes and response shapes.
// It never sends console commands, writes files, creates backups or changes power state.
// Results are also written to probe-output.json (gitignored).

import { writeFileSync } from 'node:fs';
import { ConfigError, loadConfig } from '../src/config.ts';
import { PteroClient, type ApiResponse } from '../src/api.ts';
import { mergedEnv, readSettings } from '../src/settings.ts';

let cfg: ReturnType<typeof loadConfig>;
try {
  cfg = loadConfig(mergedEnv(readSettings()));
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`Config error: ${err.message}`);
  process.exit(1);
}
const api = new PteroClient({ panelUrl: cfg.panelUrl, clientKey: cfg.clientKey, retries: 2 });
const useLive = process.argv.includes('--live');
if (cfg.servers.staging && useLive) {
  console.error('A staging server is configured, so --live is refused. The probe always uses staging when it exists.');
  process.exit(1);
}
if (!cfg.servers.staging && !useLive) {
  console.error(
    'No STAGING_SERVER_ID is set. Run "npm run probe -- --live" to probe the live server read-only ' +
      '(GET requests only, no writes, no console commands), or set STAGING_SERVER_ID.',
  );
  process.exit(1);
}
const target = cfg.servers.staging ? 'STAGING' : 'LIVE (read-only, --live)';
const id: string = cfg.servers.staging ?? cfg.servers.live; // the ONLY server this script touches
const S = `/servers/${id}`;

interface Check { name: string; request: string; status: number | string; ms?: number; shape?: unknown; notes?: string[] }
const results: Check[] = [];

// ---- helpers -------------------------------------------------------------

const SENSITIVE_KEY = /token|secret|password|passwd|key|signature|url|socket|sftp|ip|alias|uuid|email|username/i;

/** Structure of a value with long and sensitive values hidden. */
function shape(v: unknown, depth = 0): unknown {
  if (v === null || v === undefined) return String(v);
  if (Array.isArray(v)) return v.length === 0 ? '[]' : [shape(v[0], depth + 1), `(${v.length} items)`];
  if (typeof v === 'object') {
    if (depth > 6) return '{…}';
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        SENSITIVE_KEY.test(k) && (typeof x === 'string' || typeof x === 'number') ? `<${typeof x}, hidden>` : shape(x, depth + 1),
      ]),
    );
  }
  if (typeof v === 'string') return v.length <= 48 ? api.redact(v) : `<string(${v.length})>`;
  return v;
}

async function check(name: string, method: string, path: string, query?: Record<string, string>, as: 'json' | 'text' | 'bytes' = 'json', notes?: (r: ApiResponse) => string[]) {
  const request = `${method} /api/client${path}${query ? '?' + new URLSearchParams(query) : ''}`;
  try {
    const r = await api.request(method, path, { query, as, throwOnError: false });
    const entry: Check = { name, request, status: r.status, ms: r.ms };
    if (typeof r.data === 'string') entry.shape = `<text, ${r.data.length} chars, content-type ${r.headers.get('content-type')}>`;
    else if (r.data instanceof Uint8Array) entry.shape = `<bytes(${r.data.length})>`;
    else entry.shape = shape(r.data);
    if (r.ok && notes) entry.notes = notes(r);
    results.push(entry);
    return r;
  } catch (err) {
    results.push({ name, request, status: 'ERROR', notes: [api.redact(String(err instanceof Error ? err.message : err))] });
    return undefined;
  }
}

const entriesOf = (r?: ApiResponse): { name: string; is_file: boolean; size: number; mimetype?: string }[] =>
  r?.ok && Array.isArray(r.data?.data) ? r.data.data.map((e: any) => e.attributes ?? e) : [];

// ---- 1. auth and server identity -----------------------------------------

await check('account (key works)', 'GET', '/account', undefined, 'json', (r) => [`admin flag: ${r.data?.attributes?.admin}`]);

// Admin accounts only see servers they don't own with ?type=admin; check both.
await check('server list, admin view (?type=admin)', 'GET', '', { type: 'admin' }, 'json', (r) => {
  const ids = (r.data?.data ?? []).map((s: any) => s.attributes?.identifier);
  return [`${ids.length} server(s) visible`, `live id visible: ${ids.includes(cfg.servers.live)}`];
});
await check('server list (key can see these)', 'GET', '', undefined, 'json', (r) => {
  const ids = (r.data?.data ?? []).map((s: any) => s.attributes?.identifier);
  return [
    `${ids.length} server(s) visible`,
    `staging id visible: ${cfg.servers.staging ? ids.includes(cfg.servers.staging) : '(none configured)'}`,
    `live id visible: ${ids.includes(cfg.servers.live)}`,
  ];
});

await check('server details', 'GET', S, { include: 'egg' }, 'json', (r) => {
  const a = r.data?.attributes ?? {};
  return [
    `name: ${a.name}`,
    `node: ${a.node}`,
    `egg (relationship): ${a.relationships?.egg?.attributes?.name ?? '(not included)'}`,
    `docker_image: ${a.docker_image}`,
    `invocation: ${api.redact(String(a.invocation ?? '')).slice(0, 160)}`,
    `limits: ${JSON.stringify(a.limits)}`,
    `status/suspended/installing: ${a.status} / ${a.is_suspended} / ${a.is_installing}`,
  ];
});

// ---- 2. status ------------------------------------------------------------

await check('resources (server_status)', 'GET', `${S}/resources`, undefined, 'json', (r) => {
  const a = r.data?.attributes ?? {};
  return [`current_state: ${a.current_state}`, `resources: ${JSON.stringify(a.resources)}`];
});

// ---- 3. startup variables (detect_platform) -------------------------------

await check('startup variables', 'GET', `${S}/startup`, undefined, 'json', (r) => {
  const vars = (r.data?.data ?? []).map((v: any) => v.attributes ?? v);
  return [
    `startup: ${api.redact(String(r.data?.meta?.startup_command ?? '')).slice(0, 160)}`,
    ...vars.map((v: any) =>
      `${v.env_variable} = ${/pass|secret|token|key/i.test(v.env_variable) ? '<hidden>' : JSON.stringify(v.server_value ?? v.default_value)}`,
    ),
  ];
});

// ---- 4. files: list, contents, download, upload ---------------------------

const root = await check('files list /', 'GET', `${S}/files/list`, { directory: '/' }, 'json', (r) =>
  [entriesOf(r).map((e) => (e.is_file ? e.name : e.name + '/')).join(', ')],
);
const rootNames = new Set(entriesOf(root).map((e) => e.name));

for (const dir of ['plugins', 'mods', 'config', 'crash-reports', 'logs', 'defaultconfigs', 'world/datapacks']) {
  if (!dir.includes('/') && !rootNames.has(dir)) {
    results.push({ name: `files list /${dir}`, request: '-', status: 'skipped', notes: ['not present at root'] });
    continue;
  }
  await check(`files list /${dir}`, 'GET', `${S}/files/list`, { directory: `/${dir}` }, 'json', (r) => {
    const es = entriesOf(r);
    const jars = es.filter((e) => e.is_file && e.name.endsWith('.jar'));
    return [`${es.length} entries, ${jars.length} jar(s)`, `sample: ${es.slice(0, 6).map((e) => e.name).join(', ')}`];
  });
}

const BOOT = /Starting minecraft server version|This server is running|Loading Minecraft|Fabric Loader|Quilt Loader|NeoForge|Forge Mod Loader|MinecraftForge|Paper version|Purpur|Spigot|Loading \d+ mods|Loading server plugin|Done \(/i;
await check('file contents logs/latest.log (raw text)', 'GET', `${S}/files/contents`, { file: '/logs/latest.log' }, 'text', (r) => {
  const lines = String(r.data).split(/\r?\n/);
  const boot = lines.filter((l) => BOOT.test(l)).slice(0, 10).map((l) => '  | ' + l.slice(0, 170));
  return [`${lines.length} lines`, 'boot lines found:', ...boot];
});

// Does /files/contents enforce a size cap? Try a jar (binary) if one exists, to learn how it responds.
const jarDir = rootNames.has('plugins') ? 'plugins' : rootNames.has('mods') ? 'mods' : undefined;
let sampleJar: string | undefined;
if (jarDir) {
  const list = await api.request('GET', `${S}/files/list`, { query: { directory: `/${jarDir}` }, throwOnError: false });
  const jar = entriesOf(list).filter((e) => e.is_file && e.name.endsWith('.jar')).sort((a, b) => a.size - b.size)[0];
  if (jar) sampleJar = `/${jarDir}/${jar.name}`;
}

if (sampleJar) {
  const dl = await check(`file download URL for ${sampleJar}`, 'GET', `${S}/files/download`, { file: sampleJar });
  const signedUrl: string | undefined = dl?.ok ? dl.data?.attributes?.url : undefined;
  if (signedUrl) {
    const host = new URL(signedUrl).host;
    try {
      const r = await api.signed<Uint8Array>('GET', signedUrl, { as: 'bytes', throwOnError: false });
      const bytes = r.data instanceof Uint8Array ? r.data : new Uint8Array();
      const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
      results.push({
        name: 'signed download fetch (Wings)', request: `GET https://${host}/download/file?token=[REDACTED]`, status: r.status, ms: r.ms,
        notes: [`${bytes.length} bytes, zip magic: ${isZip}`, `served by host: ${host}`],
      });
    } catch (err) {
      results.push({ name: 'signed download fetch (Wings)', request: `GET ${host}`, status: 'ERROR', notes: [api.redact(String(err))] });
    }
  }
  await check(`file contents on a jar ${sampleJar} (binary via contents?)`, 'GET', `${S}/files/contents`, { file: sampleJar }, 'bytes', (r) => {
    const b = r.data as Uint8Array;
    return [`${b.length} bytes, zip magic: ${b[0] === 0x50 && b[1] === 0x4b}`];
  });
} else {
  results.push({ name: 'file download', request: '-', status: 'skipped', notes: ['no jar in plugins/ or mods/ to test with'] });
}

// Upload: only mint the signed URL (does not write anything); report its shape.
await check('file upload URL (mint only, nothing uploaded)', 'GET', `${S}/files/upload`, undefined, 'json', (r) => {
  const u: string | undefined = r.data?.attributes?.url;
  return u ? [`signed upload host: ${new URL(u).host}`, 'upload is multipart POST of field "files" to this URL + &directory=/target'] : [];
});

// ---- 5. backups ---------------------------------------------------------------

await check('backups list', 'GET', `${S}/backups`, undefined, 'json', (r) => {
  const list = (r.data?.data ?? []).map((b: any) => b.attributes ?? b);
  const last = list.at(-1);
  return [
    `${list.length} backup(s); meta: ${JSON.stringify(r.data?.meta ?? {})}`,
    last ? `latest: completed_at=${last.completed_at} is_successful=${last.is_successful} is_locked=${last.is_locked} bytes=${last.bytes}` : 'no backups yet',
  ];
});

// ---- 6. websocket (console) ---------------------------------------------------

const wsTok = await check('websocket credentials', 'GET', `${S}/websocket`);
const creds = wsTok?.ok ? (wsTok.data?.data ?? wsTok.data?.attributes) : undefined;
if (creds?.token && creds?.socket) {
  results.push(await probeWebsocket(creds.socket, creds.token));
} else {
  results.push({ name: 'websocket connect', request: '-', status: 'skipped', notes: ['no token/socket in credentials response'] });
}

async function probeWebsocket(socketUrl: string, token: string): Promise<Check> {
  const notes: string[] = [`socket host: ${new URL(socketUrl).host}`];
  const events = new Map<string, number>();
  let status = 'no auth reply';
  const started = Date.now();
  await new Promise<void>((resolve) => {
    let ws: WebSocket;
    try {
      // Node's built-in WebSocket (undici) accepts non-standard { headers }; Wings checks Origin against the panel URL.
      ws = new WebSocket(socketUrl, { headers: { Origin: cfg.panelUrl } } as unknown as string[]);
    } catch (err) {
      status = 'ERROR';
      notes.push(api.redact(String(err)));
      return resolve();
    }
    const done = () => { try { ws.close(); } catch { /* ignore */ } resolve(); };
    const timer = setTimeout(done, 8000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ event: 'auth', args: [token] })));
    ws.addEventListener('error', (e) => { status = 'ERROR'; notes.push(api.redact(String((e as ErrorEvent).message || 'websocket error (see close code below)'))); clearTimeout(timer); done(); });
    ws.addEventListener('close', (e) => { notes.push(`closed: code ${e.code} ${api.redact(e.reason ?? '')}`); clearTimeout(timer); resolve(); });
    ws.addEventListener('message', (m) => {
      let msg: { event?: string; args?: unknown[] };
      try { msg = JSON.parse(String(m.data)); } catch { return; }
      const ev = msg.event ?? '?';
      events.set(ev, (events.get(ev) ?? 0) + 1);
      if (ev === 'auth success') {
        status = 'auth success';
        // read-only requests: replay recent console output and current stats
        ws.send(JSON.stringify({ event: 'send logs', args: [null] }));
        ws.send(JSON.stringify({ event: 'send stats', args: [null] }));
      } else if (ev === 'status') {
        notes.push(`status event: ${JSON.stringify(msg.args)}`);
      } else if (ev === 'stats' && events.get('stats') === 1) {
        try { notes.push(`stats keys: ${Object.keys(JSON.parse(String(msg.args?.[0]))).join(', ')}`); } catch { /* ignore */ }
      } else if (ev === 'jwt error' || ev === 'daemon error') {
        status = ev;
        notes.push(`${ev}: ${api.redact(JSON.stringify(msg.args)).slice(0, 200)}`);
      }
    });
  });
  notes.push(`events received: ${[...events].map(([k, v]) => `${k}×${v}`).join(', ') || 'none'}`);
  return { name: 'websocket connect + auth (no commands sent)', request: 'WSS [socket] auth/send logs/send stats', status, ms: Date.now() - started, notes };
}

// ---- report ---------------------------------------------------------------------

console.log(`\nPterodactyl API probe: ${cfg.panelUrl}  (${target} server ${id})\n`);
for (const r of results) {
  const mark = typeof r.status === 'number' ? (r.status < 300 ? 'OK ' : 'ERR') : r.status === 'auth success' ? 'OK ' : '-- ';
  console.log(`${mark} [${r.status}] ${r.name}${r.ms !== undefined ? ` (${r.ms}ms)` : ''}`);
  console.log(`     ${r.request}`);
  for (const n of r.notes ?? []) console.log(`     ${n}`);
}
writeFileSync('probe-output.json', JSON.stringify(results, null, 2));
console.log('\nFull response shapes written to probe-output.json');
