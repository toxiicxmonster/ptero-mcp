// A tiny in-memory Pterodactyl panel + Wings + Modrinth + Hangar, on plain node:http.
// Tests must never reach the real panel or real marketplaces: everything points at this server.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export const KEY = 'ptlc_TESTKEY0123456789abcdef';
/** The real panel refuses /files/contents above its file-editor limit; the mock uses a small cap to exercise that. */
export const EDITOR_CAP = 64 * 1024;

export interface MockServer {
  name: string;
  egg: string;
  startup: Record<string, string>;
  files: Map<string, Uint8Array>; // "/plugins/x.jar" -> bytes; folders are implied
  dirs: Set<string>; // explicit (possibly empty) folders, e.g. "/plugins"
  backups: { uuid: string; name: string; is_successful: boolean; is_locked: boolean; checksum: string | null; bytes: number; created_at: string; completed_at: string | null }[];
  backupLimit: number;
  failNextBackup?: boolean;
  /** Cut off this many signed downloads mid-transfer (like a timeout on a slow Wings link). */
  cutDownloads?: number;
  /** Drop the connection on this many backup status polls (a network blip while the backup keeps running). */
  dropBackupPolls?: number;
  /** Wings download tokens handed out / used: real Wings accepts each signed URL once. */
  downloadTokens?: { issued: number; used: Set<string> };
  power: string[];
  commands: string[];
  state: string;
}

let backupSeq = 0;

export function mockServer(name: string, egg: string, files: Record<string, string | Uint8Array>, startup: Record<string, string> = {}): MockServer {
  const m = new Map<string, Uint8Array>();
  for (const [p, v] of Object.entries(files)) m.set(p, typeof v === 'string' ? new TextEncoder().encode(v) : v);
  return { name, egg, startup, files: m, dirs: new Set(), backups: [], backupLimit: 4, power: [], commands: [], state: 'running' };
}

export interface MarketVersion {
  version: string;
  loaders: string[];
  gameVersions: string[];
  fileName: string;
  bytes: Uint8Array;
  badHash?: boolean;
  channel?: 'release' | 'beta' | 'alpha';
}

export interface MockOptions {
  servers: Record<string, MockServer>;
  modrinth?: Record<string, { title: string; versions: MarketVersion[] }>;
  hangar?: Record<string, { name: string; versions: MarketVersion[] }>;
  /** sha512 of an installed jar -> Modrinth version info (for /version_files and /version_files/update). */
  /** Spiget: resource id -> resource. */
  spiget?: Record<string, { name: string; version: string; bytes: Uint8Array; premium?: boolean; external?: boolean; tested?: string[] }>;
  /** GeyserMC download API: project -> latest build (spigot download). */
  geysermc?: Record<string, { version: string; build: number; bytes: Uint8Array; badHash?: boolean }>;
  /** GitHub releases: "owner/repo" -> latest release with one jar asset. digest: published sha256 (none, correct or wrong). */
  github?: Record<string, { tag: string; bytes: Uint8Array; digest?: 'none' | 'good' | 'bad' }>;
  /** EssentialsX Jenkins: last successful build number and its jars (file name -> bytes). */
  essxCi?: { number: number; jars: Record<string, Uint8Array> };
  modrinthByHash?: Record<string, { current: { id: string; project_id: string; version_number: string }; latest?: { id: string; project_id: string; version_number: string } }>;
}

export async function startMockPanel(opts: MockOptions) {
  const requests: string[] = [];
  const webhooks: string[] = [];
  const webhookCalls: { path: string; body: any }[] = [];
  const cdn =new Map<string, Uint8Array>();
  let base = '';

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    try {
      await route(req, res, url);
    } catch (err) {
      send(res, 500, { errors: [{ code: 'MockError', detail: String(err) }] });
    }
  });

  async function route(req: IncomingMessage, res: ServerResponse, url: URL) {
    const p = url.pathname;

    // ---- marketplaces and Discord (no auth) ----
    if (p === '/modrinth/v2/version_files' || p === '/modrinth/v2/version_files/update') {
      const b = JSON.parse(new TextDecoder().decode(await body(req)));
      const out: Record<string, unknown> = {};
      for (const h of b.hashes as string[]) {
        const e = opts.modrinthByHash?.[h];
        const v = p.endsWith('/update') ? e?.latest : e?.current;
        if (v) out[h] = v;
      }
      return send(res, 200, out);
    }
    if (p.startsWith('/api/webhooks/') && req.method === 'POST') {
      const wb = JSON.parse(new TextDecoder().decode(await body(req)));
      webhooks.push(wb.content);
      webhookCalls.push({ path: p, body: wb });
      res.writeHead(204);
      return res.end();
    }
    let m =/^\/modrinth\/v2\/project\/([^/]+)(\/version)?$/.exec(p);
    if (m) {
      const proj = opts.modrinth?.[m[1]!];
      if (!proj) return send(res, 404, { error: 'not_found' });
      if (!m[2]) return send(res, 200, { slug: m[1], title: proj.title });
      return send(res, 200, proj.versions.map((v, i) => {
        cdn.set(`${m![1]}/${v.fileName}`, v.bytes);
        return {
          id: `v${i}`, version_number: v.version, name: v.version, version_type: v.channel ?? 'release', loaders: v.loaders, game_versions: v.gameVersions, dependencies: [],
          files: [{ primary: true, filename: v.fileName, url: `${base}/cdn/${m![1]}/${v.fileName}`, size: v.bytes.length,
            hashes: { sha512: v.badHash ? 'ab'.repeat(64) : createHash('sha512').update(v.bytes).digest('hex'), sha1: createHash('sha1').update(v.bytes).digest('hex') } }],
        };
      }));
    }
    m = /^\/hangar\/api\/v1\/projects\/([^/]+)(\/versions)?$/.exec(p);
    if (m) {
      const proj = opts.hangar?.[m[1]!];
      if (!proj) return send(res, 404, {});
      if (!m[2]) return send(res, 200, { name: proj.name });
      return send(res, 200, { result: proj.versions.map((v) => {
        cdn.set(`${m![1]}/${v.fileName}`, v.bytes);
        return {
          name: v.version, platformDependencies: { PAPER: v.gameVersions }, pluginDependencies: {},
          downloads: { PAPER: { downloadUrl: `${base}/cdn/${m![1]}/${v.fileName}`, externalUrl: null,
            fileInfo: { name: v.fileName, sizeBytes: v.bytes.length, sha256Hash: v.badHash ? '00'.repeat(32) : createHash('sha256').update(v.bytes).digest('hex') } } },
        };
      }) });
    }
    m = /^\/geysermc\/v2\/projects\/([^/]+)\/versions\/([^/]+)\/builds\/([^/]+)(\/downloads\/spigot)?$/.exec(p);
    if (m) {
      const g = opts.geysermc?.[m[1]!];
      if (!g) return send(res, 404, {});
      if (m[4]) {
        res.writeHead(200, { 'content-type': 'application/java-archive' });
        return res.end(g.bytes);
      }
      return send(res, 200, { project_id: m[1], project_name: m[1] === 'floodgate' ? 'Floodgate' : 'Geyser', version: g.version, build: g.build,
        downloads: { spigot: { name: `${m[1]}-spigot.jar`, sha256: g.badHash ? '00'.repeat(32) : createHash('sha256').update(g.bytes).digest('hex') } } });
    }
    m = /^\/github\/repos\/([^/]+\/[^/]+)\/releases\/latest$/.exec(p);
    if (m) {
      const g = opts.github?.[m[1]!];
      if (!g) return send(res, 404, {});
      const digest = g.digest === 'good' ? `sha256:${createHash('sha256').update(g.bytes).digest('hex')}` : g.digest === 'bad' ? `sha256:${'00'.repeat(32)}` : null;
      return send(res, 200, { tag_name: g.tag, draft: false, prerelease: false,
        assets: [{ name: 'nuvotifier.jar', size: g.bytes.length, digest, browser_download_url: `${base}/ghdl/${m[1]}/nuvotifier.jar` }] });
    }
    if (p === '/essx/job/EssentialsX/lastSuccessfulBuild/api/json' && opts.essxCi) {
      return send(res, 200, { number: opts.essxCi.number, artifacts: Object.keys(opts.essxCi.jars).map((f) => ({ fileName: f, relativePath: `jars/${f}` })) });
    }
    m = /^\/essx\/job\/EssentialsX\/(\d+)\/artifact\/jars\/([^/]+)$/.exec(p);
    if (m && opts.essxCi) {
      const bytes = opts.essxCi.jars[decodeURIComponent(m[2]!)];
      if (!bytes || Number(m[1]) !== opts.essxCi.number) return send(res, 404, {});
      res.writeHead(200, { 'content-type': 'application/java-archive' });
      return res.end(bytes);
    }
    m = /^\/ghdl\/([^/]+\/[^/]+)\/[^/]+$/.exec(p);
    if (m) {
      const g = opts.github?.[m[1]!];
      if (!g) return send(res, 404, {});
      res.writeHead(200, { 'content-type': 'application/java-archive' });
      return res.end(g.bytes);
    }
    // Spiget (SpigotMC mirror): resource, search, latest version, download.
    m = /^\/spiget\/v2\/(?:resources\/(\d+)(\/versions\/latest|\/download)?|search\/resources\/([^/]+))$/.exec(p);
    if (m) {
      const all = Object.entries(opts.spiget ?? {}).map(([id, r]) => ({ id: Number(id), ...r }));
      const meta = (r: (typeof all)[number]) => ({ id: r.id, name: r.name, premium: !!r.premium, external: !!r.external, file: { type: '.jar' }, testedVersions: r.tested ?? [] });
      if (m[3]) return send(res, 200, all.filter((r) => r.name.toLowerCase().includes(decodeURIComponent(m![3]!).toLowerCase())).map(meta));
      const r = all.find((x) => x.id === Number(m![1]));
      if (!r) return send(res, 404, {});
      if (m[2] === '/versions/latest') return send(res, 200, { name: r.version });
      if (m[2] === '/download') {
        res.writeHead(200, { 'content-type': 'application/java-archive' });
        return res.end(r.bytes);
      }
      return send(res, 200, meta(r));
    }
    m = /^\/cdn\/(.+)$/.exec(p);
    if (m) {
      const bytes = cdn.get(decodeURIComponent(m[1]!));
      if (!bytes) return send(res, 404, {});
      res.writeHead(200, { 'content-type': 'application/java-archive' });
      return res.end(bytes);
    }

    // ---- Wings signed download/upload (token in query, no API key) ----
    if (p === '/download/file' && req.method === 'GET') {
      if (req.headers.authorization) return send(res, 400, { error: 'API key must not be sent to Wings' });
      const srv = opts.servers[url.searchParams.get('server') ?? ''];
      const bytes = srv?.files.get(url.searchParams.get('file') ?? '');
      const token = url.searchParams.get('token') ?? '';
      if (!token.startsWith('signed') || !bytes) return send(res, 404, {});
      // Like real Wings: a signed URL is good for one use, even when that use was cut off.
      const used = (srv!.downloadTokens ??= { issued: 0, used: new Set() }).used;
      if (used.has(token)) return send(res, 404, { error: 'The requested resource was not found on this server.' });
      used.add(token);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) });
      if (srv!.cutDownloads) {
        srv!.cutDownloads--;
        res.write(bytes.subarray(0, Math.floor(bytes.length / 2)));
        return void res.destroy();
      }
      return res.end(bytes);
    }
    if (p === '/upload/file' && req.method === 'POST') {
      const s = opts.servers[url.searchParams.get('server') ?? ''];
      if (!s || url.searchParams.get('token') !== 'signed') return send(res, 401, {});
      const form = await new Response((await body(req)) as BodyInit, { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
      const dir = url.searchParams.get('directory') ?? '/';
      for (const f of form.getAll('files') as File[]) s.files.set(`${dir.replace(/\/$/, '')}/${f.name}`, new Uint8Array(await f.arrayBuffer()));
      res.writeHead(200);
      return res.end();
    }

    // ---- client API (bearer auth) ----
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(res, 401, { errors: [{ code: 'AuthenticationException', detail: 'Unauthenticated.' }] });
    m = /^\/api\/client\/servers\/([^/]+)(\/.*)?$/.exec(p);
    if (!m) return send(res, 404, {});
    const s = opts.servers[m[1]!];
    if (!s) return send(res, 404, { errors: [{ code: 'NotFoundHttpException', detail: 'server not found' }] });
    const sub = m[2] ?? '';
    const q = (k: string) => url.searchParams.get(k) ?? '';

    if (sub === '' && req.method === 'GET') {
      return send(res, 200, { object: 'server', attributes: {
        identifier: m[1], name: s.name, docker_image: 'ghcr.io/pterodactyl/yolks:java_21', invocation: 'java -jar server.jar',
        limits: { memory: 4096 }, feature_limits: { backups: s.backupLimit }, sftp_details: { ip: '127.0.0.1', port: 2022 },
        relationships: { egg: { object: 'egg', attributes: { name: s.egg } }, allocations: { object: 'list', data: [{ object: 'allocation', attributes: { ip: '127.0.0.1', port: 25565, is_default: true } }] } },
      } });
    }
    if (sub === '/resources') return send(res, 200, { object: 'stats', attributes: { current_state: s.state, resources: { memory_bytes: 1e9, cpu_absolute: 12.5, disk_bytes: 2e9, uptime: 3_600_000 } } });
    if (sub === '/startup') return send(res, 200, { object: 'list', data: Object.entries(s.startup).map(([k, v]) => ({ object: 'egg_variable', attributes: { env_variable: k, server_value: v } })), meta: {} });
    if (sub === '/files/list') {
      const dir = norm(q('directory'));
      const children = new Map<string, { is_file: boolean; size: number }>();
      for (const [f, b] of s.files) {
        if (!f.startsWith(dir === '/' ? '/' : dir + '/')) continue;
        const rest = f.slice(dir === '/' ? 1 : dir.length + 1).split('/');
        if (rest.length === 1) children.set(rest[0]!, { is_file: true, size: b.length });
        else if (!children.has(rest[0]!)) children.set(rest[0]!, { is_file: false, size: 4096 });
      }
      for (const d of s.dirs) {
        if (d.startsWith(dir === '/' ? '/' : dir + '/')) {
          const first = d.slice(dir === '/' ? 1 : dir.length + 1).split('/')[0]!;
          if (!children.has(first)) children.set(first, { is_file: false, size: 4096 });
        }
      }
      if (children.size === 0 && dir !== '/' && !s.dirs.has(dir)) return missing(res);
      return send(res, 200, { object: 'list', data: [...children].map(([name, e]) => ({ object: 'file_object', attributes: { name, ...e, modified_at: '2026-12-01T00:00:00+00:00' } })) });
    }
    if (sub === '/files/contents') {
      const b = s.files.get(norm(q('file')));
      if (!b) return missing(res);
      if (b.length > EDITOR_CAP) return send(res, 400, { errors: [{ code: 'FileSizeTooLargeException', status: '400', detail: 'The file you are attempting to open is too large to view in the file editor.' }] });
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(b);
    }
    if (sub === '/files/download') {
      if (!s.files.has(norm(q('file')))) return missing(res);
      const n = ++(s.downloadTokens ??= { issued: 0, used: new Set() }).issued;
      return send(res, 200, { object: 'signed_url', attributes: { url: `${base}/download/file?token=signed${n}&server=${m[1]}&file=${encodeURIComponent(norm(q('file')))}` } });
    }
    if (sub === '/files/write' && req.method === 'POST') {
      s.files.set(norm(q('file')), await body(req));
      res.writeHead(204);
      return res.end();
    }
    if (sub === '/files/upload') return send(res, 200, { object: 'signed_url', attributes: { url: `${base}/upload/file?token=signed&server=${m[1]}` } });
    if (sub === '/files/create-folder' && req.method === 'POST') {
      const b = JSON.parse(new TextDecoder().decode(await body(req)));
      s.dirs.add(norm(`${b.root}/${b.name}`));
      res.writeHead(204);
      return res.end();
    }
    if (sub === '/files/rename' && req.method === 'PUT') {
      const b = JSON.parse(new TextDecoder().decode(await body(req)));
      for (const f of b.files) {
        const from = norm(`${b.root}/${f.from}`);
        const bytes = s.files.get(from);
        if (!bytes) return send(res, 404, {});
        s.files.delete(from);
        s.files.set(norm(`${b.root}/${f.to}`), bytes);
      }
      res.writeHead(204);
      return res.end();
    }
    if (sub === '/command' && req.method === 'POST') {
      s.commands.push(JSON.parse(new TextDecoder().decode(await body(req))).command);
      res.writeHead(204);
      return res.end();
    }
    if (sub === '/power' && req.method === 'POST') {
      s.power.push(JSON.parse(new TextDecoder().decode(await body(req))).signal);
      res.writeHead(204);
      return res.end();
    }
    if (sub === '/backups' && req.method === 'GET') return send(res, 200, { object: 'list', data: s.backups.map((b) => ({ object: 'backup', attributes: b })), meta: { backup_count: s.backups.length } });
    if (sub === '/backups' && req.method === 'POST') {
      if (s.backups.length >= s.backupLimit) return send(res, 400, { errors: [{ code: 'TooManyBackupsException', detail: 'limit reached' }] });
      const b = { uuid: `b${++backupSeq}`, name: JSON.parse(new TextDecoder().decode(await body(req))).name, is_successful: false, is_locked: false, checksum: null, bytes: 0, created_at: new Date().toISOString(), completed_at: null };
      s.backups.push(b);
      return send(res, 200, { object: 'backup', attributes: b });
    }
    m = /^\/backups\/([^/]+)$/.exec(sub);
    if (m && req.method === 'DELETE') {
      const i = s.backups.findIndex((x) => x.uuid === m![1]);
      if (i < 0) return send(res, 404, {});
      if (s.backups[i]!.is_locked) return send(res, 400, { errors: [{ code: 'BackupLockedException', detail: 'locked' }] });
      s.backups.splice(i, 1);
      res.writeHead(204);
      return res.end();
    }
    if (m) {
      const b = s.backups.find((x) => x.uuid === m![1]);
      if (!b) return send(res, 404, {});
      if (s.dropBackupPolls) { // the connection drops; the backup carries on
        s.dropBackupPolls--;
        return void req.socket.destroy();
      }
      if (!b.completed_at) { // finishes on the first poll
        b.completed_at = new Date().toISOString();
        b.is_successful = !s.failNextBackup;
        b.bytes = b.is_successful ? 123_456 : 0;
        b.checksum = b.is_successful ? 'sha1:abc' : null;
        s.failNextBackup = false;
      }
      return send(res, 200, { object: 'backup', attributes: b });
    }
    if (sub === '/websocket') return send(res, 200, { data: { token: 'eyJmock.eyJmock.sig', socket: 'ws://127.0.0.1:9/unreachable' } });
    return send(res, 404, {});
  }

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: base,
    host: new URL(base).host,
    requests,
    webhooks,
    webhookCalls,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/** Pterodactyl 2.0 (verified on a 2.0-develop panel) answers missing files and folders with this 500, not a 404. */
function missing(res: ServerResponse) {
  send(res, 500, { errors: [{ code: 'DaemonConnectionException', status: '500', detail: 'There was an error while communicating with the machine running this server.' }] });
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return new Uint8Array(Buffer.concat(chunks));
}

const norm = (p: string) => '/' + p.split('/').filter(Boolean).join('/');
