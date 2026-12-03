// Detect the server platform and Minecraft version at runtime. Nothing here is hardcoded per server.
// Signals, cheapest first: egg name, startup variables, root folder layout, versions/ folder,
// a server-list ping, and boot lines in logs/latest.log (often rotated away, so only a fallback).

import { connect } from 'node:net';
import type { Panel } from './panel.ts';

export type Platform = 'vanilla' | 'paper' | 'purpur' | 'spigot' | 'fabric' | 'quilt' | 'forge' | 'neoforge' | 'unknown';

export interface PlatformInfo {
  platform: Platform;
  mcVersion?: string;
  loaderVersion?: string;
  addonDirs: ('plugins' | 'mods')[];
  confidence: 'high' | 'medium' | 'low';
  evidence: string[];
  detectedAt: string;
}

/** Which Modrinth loader tags / Hangar platforms can run on each platform. */
export const COMPATIBLE_LOADERS: Record<Platform, string[]> = {
  purpur: ['purpur', 'paper', 'spigot', 'bukkit'],
  paper: ['paper', 'spigot', 'bukkit'],
  spigot: ['spigot', 'bukkit'],
  fabric: ['fabric'],
  quilt: ['quilt', 'fabric'],
  forge: ['forge'],
  neoforge: ['neoforge'],
  vanilla: [],
  unknown: [],
};

export const addonDirFor = (p: Platform): 'plugins' | 'mods' | undefined =>
  ['paper', 'purpur', 'spigot'].includes(p) ? 'plugins' : ['fabric', 'quilt', 'forge', 'neoforge'].includes(p) ? 'mods' : undefined;

const VERSION = /\b(\d{1,2}\.\d{1,2}(?:\.\d{1,2})?)\b/;

/** Platforms named in free text (egg names, ping version strings, log lines), most specific first. */
function platformFromText(text: string): Platform | undefined {
  const t = text.toLowerCase();
  if (/purpur/.test(t)) return 'purpur';
  if (/\bpaper\b|papermc|folia/.test(t)) return 'paper';
  if (/neoforge|neoforged/.test(t)) return 'neoforge';
  if (/\bquilt\b/.test(t)) return 'quilt';
  if (/\bfabric\b/.test(t)) return 'fabric';
  if (/\bforge\b|minecraftforge/.test(t)) return 'forge';
  if (/spigot|bukkit/.test(t)) return 'spigot';
  if (/vanilla|mojang/.test(t)) return 'vanilla';
  return undefined;
}

export interface Signals {
  eggName?: string;
  startup?: Record<string, string>;
  root: string[]; // names in /, folders suffixed with "/"
  configDir?: string[];
  versionsDir?: string[];
  librariesNet?: string[]; // names in libraries/net/
  ping?: { version?: string; online?: number; max?: number };
  latestLog?: string;
}

/** Pure decision function over collected signals (unit-tested). */
export function decidePlatform(s: Signals): Omit<PlatformInfo, 'detectedAt'> {
  const votes = new Map<Platform, number>();
  const evidence: string[] = [];
  const vote = (p: Platform | undefined, weight: number, why: string) => {
    if (!p) return;
    votes.set(p, (votes.get(p) ?? 0) + weight);
    evidence.push(`${why} → ${p}`);
  };
  const root = new Set(s.root);
  const has = (n: string) => root.has(n);

  if (s.eggName) vote(platformFromText(s.eggName), 3, `egg "${s.eggName}"`);

  const vars = s.startup ?? {};
  for (const k of Object.keys(vars)) {
    if (/^NEOFORGE/i.test(k)) vote('neoforge', 2, `startup variable ${k}`);
    else if (/^FORGE/i.test(k)) vote('forge', 2, `startup variable ${k}`);
    else if (/^QUILT/i.test(k)) vote('quilt', 2, `startup variable ${k}`);
    else if (/^FABRIC/i.test(k)) vote('fabric', 2, `startup variable ${k}`);
  }
  if (vars.SERVER_JARFILE) vote(platformFromText(vars.SERVER_JARFILE), 1, `jar name ${vars.SERVER_JARFILE}`);

  // Folder layout
  if (has('purpur.yml')) vote('purpur', 4, 'purpur.yml at root');
  if (s.configDir?.some((n) => /^paper-(global|world-defaults)\.yml$/.test(n)) || has('paper.yml')) vote('paper', 3, 'paper config files');
  if (has('spigot.yml') && !votes.has('paper') && !votes.has('purpur')) vote('spigot', 1, 'spigot.yml at root');
  if (has('.fabric/') || has('fabric-server-launch.jar') || has('fabric-server-launcher.properties')) vote('fabric', 3, 'Fabric launcher files');
  if (has('.quilt/') || has('quilt-server-launch.jar')) vote('quilt', 4, 'Quilt launcher files');
  // Library folders only mean a mod loader on servers without plugins/: Paper 26.x ships net/neoforged libraries too.
  const pluginServer = has('plugins/') && !has('mods/');
  if (!pluginServer && s.librariesNet?.includes('neoforged/')) vote('neoforge', 4, 'libraries/net/neoforged');
  else if (!pluginServer && s.librariesNet?.includes('minecraftforge/')) vote('forge', 3, 'libraries/net/minecraftforge');
  if (has('plugins/') && !has('mods/')) evidence.push('plugins/ present (plugin server)');
  if (has('mods/')) evidence.push('mods/ present (modded server)');

  if (s.ping?.version) vote(platformFromText(s.ping.version), 2, `server ping version "${s.ping.version}"`);

  const log = s.latestLog ?? '';
  const boot = log.split(/\r?\n/).filter((l) => /Starting minecraft server version|This server is running|Loading Minecraft .* with|ModLauncher running|Loading \d+ mods/i.test(l));
  for (const l of boot.slice(0, 5)) vote(platformFromText(l), 2, `log: ${l.replace(/^.*?\]:\s*/, '').slice(0, 100)}`);

  // Pick the platform with most weight; ties go to the earlier (more specific) entry in `order`.
  const order: Platform[] = ['purpur', 'paper', 'quilt', 'neoforge', 'forge', 'fabric', 'spigot', 'vanilla'];
  let platform: Platform = 'unknown';
  let best = 0;
  for (const p of order) if ((votes.get(p) ?? 0) > best) { best = votes.get(p)!; platform = p; }
  if (platform === 'unknown' && (has('server.jar') || has('eula.txt')) && !has('plugins/') && !has('mods/')) {
    platform = 'vanilla';
    evidence.push('no plugin/mod folders and no loader files → vanilla');
    best = 1;
  }

  // Minecraft version: ping > versions/ folder > boot log > startup variable (often "latest")
  let mcVersion: string | undefined;
  const pingVer = s.ping?.version ? VERSION.exec(s.ping.version)?.[1] : undefined;
  const dirVer = s.versionsDir?.map((n) => n.replace(/\/$/, '')).filter((n) => /^\d+\.\d+(\.\d+)?$/.test(n)).sort(compareVersions).at(-1);
  const logVer = /Starting minecraft server version (\S+)/i.exec(log)?.[1] ?? /Loading Minecraft (\S+)/i.exec(log)?.[1];
  const varVer = [vars.MINECRAFT_VERSION, vars.MC_VERSION, vars.VERSION].find((v) => v && VERSION.test(v));
  for (const [v, why] of [[pingVer, 'server ping'], [dirVer, 'versions/ folder'], [logVer, 'latest.log'], [varVer, 'startup variable']] as const) {
    if (v) { mcVersion = v; evidence.push(`Minecraft ${v} from ${why}`); break; }
  }

  const loaderVersion =
    vars.NEOFORGE_VERSION || vars.FORGE_VERSION || vars.LOADER_VERSION || vars.FABRIC_VERSION || vars.QUILT_VERSION || vars.BUILD_NUMBER || undefined;

  const addonDirs: ('plugins' | 'mods')[] = [];
  if (has('plugins/')) addonDirs.push('plugins');
  if (has('mods/')) addonDirs.push('mods');

  const confidence = best >= 5 && mcVersion ? 'high' : best >= 3 ? 'medium' : 'low';
  return { platform, mcVersion, loaderVersion: loaderVersion === 'latest' ? undefined : loaderVersion, addonDirs, confidence, evidence };
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Collect signals from the panel and decide. */
export async function detectPlatform(panel: Panel, pingFn: typeof ping = ping): Promise<PlatformInfo> {
  const [details, startup, rootEntries] = await Promise.all([panel.details(), panel.startupVariables(), panel.listDir('/')]);
  const root = rootEntries.map((e) => (e.is_file ? e.name : e.name + '/'));
  const hasDir = (n: string) => root.includes(n + '/');
  const [configDir, versionsDir, librariesNet, latestLog, pinged] = await Promise.all([
    hasDir('config') ? panel.listDirIfExists('/config').then((l) => l.map((e) => e.name)) : undefined,
    hasDir('versions') ? panel.listDirIfExists('/versions').then((l) => l.filter((e) => !e.is_file).map((e) => e.name)) : undefined,
    hasDir('libraries') ? panel.listDirIfExists('/libraries/net').then((l) => l.map((e) => (e.is_file ? e.name : e.name + '/'))) : undefined,
    hasDir('logs') ? panel.readTextIfExists('/logs/latest.log').then((t) => t?.slice(0, 200_000)).catch(() => undefined) : undefined,
    details.allocation ? pingFn(details.allocation.host, details.allocation.port).catch(() => undefined) : undefined,
  ]);
  return {
    ...decidePlatform({ eggName: details.eggName, startup, root, configDir, versionsDir, librariesNet, latestLog, ping: pinged }),
    detectedAt: new Date().toISOString(),
  };
}

// ---- Minecraft server list ping (Java edition) ------------------------------------

/** Minimal status ping: returns version name and player counts. */
export function ping(host: string, port: number, timeoutMs = 3000): Promise<{ version?: string; online?: number; max?: number }> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host, port });
    const chunks: Buffer[] = [];
    const fail = (err: Error) => { sock.destroy(); reject(err); };
    sock.setTimeout(timeoutMs, () => fail(new Error('ping timed out')));
    sock.on('error', fail);
    sock.on('connect', () => {
      const hostBuf = Buffer.from(host, 'utf8');
      const portBuf = Buffer.from([port >> 8, port & 0xff]);
      const handshake = Buffer.concat([varint(0x00), varint(-1) /* protocol -1: any version */, varint(hostBuf.length), hostBuf, portBuf, varint(1)]);
      sock.write(Buffer.concat([varint(handshake.length), handshake]));
      sock.write(Buffer.from([0x01, 0x00])); // status request
    });
    sock.on('data', (d: Buffer) => {
      chunks.push(d);
      const buf = Buffer.concat(chunks);
      try {
        let off = 0;
        const [len, a] = readVarint(buf, off); off += a;
        if (buf.length < off + len) return; // wait for more
        const [, b] = readVarint(buf, off); off += b; // packet id
        const [strLen, c] = readVarint(buf, off); off += c;
        const json = JSON.parse(buf.subarray(off, off + strLen).toString('utf8'));
        sock.destroy();
        resolve({ version: json.version?.name, online: json.players?.online, max: json.players?.max });
      } catch (err) {
        if (!(err instanceof RangeError)) fail(err as Error);
      }
    });
  });
}

function varint(n: number): Buffer {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return Buffer.from(out);
}

function readVarint(buf: Buffer, off: number): [number, number] {
  let result = 0;
  for (let i = 0; i < 5; i++) {
    if (off + i >= buf.length) throw new RangeError('incomplete');
    const b = buf[off + i]!;
    result |= (b & 0x7f) << (7 * i);
    if ((b & 0x80) === 0) return [result, i + 1];
  }
  throw new Error('varint too long');
}
