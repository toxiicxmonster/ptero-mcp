// Update checks from the server's own boot messages.
// Paper/Purpur and most plugins check for updates at startup and log lines like "A new version is available".
// We find the log covering the last boot, collect those lines, and classify each one:
//   link to modrinth.com / hangar.papermc.io  -> auto-updatable (project slug comes from the link)
//   link to a paid marketplace (BuiltByBit, Polymart) -> manual, paid
//   link to SpigotMC or anything else -> manual
//   no link -> exact Modrinth lookup by jar hash, else manual

import { gunzipSync } from 'node:zlib';
import type { AddonInfo } from './addons.ts';
import type { Panel } from './panel.ts';
import type { Override } from './settings.ts';
import { maskIps } from './util.ts';

export interface UpdateNotice {
  source: string; // plugin/mod name from the log prefix, or "server software"
  message: string; // the log line(s), timestamps stripped
  url?: string;
  versions: string[]; // version-like strings mentioned
}

export interface UpdateEntry {
  name: string;
  file?: string; // matched installed jar
  installed?: string;
  message: string;
  versionsMentioned: string[];
  url?: string;
  update: 'auto' | 'manual' | 'ignored';
  source?: 'modrinth' | 'hangar';
  project?: string;
  paid?: boolean | 'maybe';
  how: string; // one line for humans
}

const BOOT_MARKER = /Starting minecraft server version|Loading Minecraft \S+ with|ModLauncher running|Starting Minecraft server on/i;

const NOTICE = [
  /\bnew(?:er)? (?:version|update|build|release)s?\b.*\b(?:available|found|out|released)\b/i,
  /\b(?:an? )?update (?:is )?available\b/i,
  /\bupdate found\b/i,
  /\b(?:is|are|running an?) (?:now )?outdated\b|\bout of date\b|\boutdated (?:version|build)\b/i,
  /\bversions? behind\b/i,
  /\bplease (?:update|download (?:the|a) new)\b/i,
];
const NOT_A_NOTICE = /\b(?:up[- ]to[- ]date|no (?:new )?updates?(?: (?:found|available))?|(?:running|using|have|on) the (?:latest|newest)|checking for updates|update check(?:er)? (?:disabled|failed)|could not check)\b/i;
const URL_RE = /https?:\/\/[^\s)\]>"'§]+/;
const VERSION_RE = /\bv?(\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.]+)?)\b/g;

/** Strip "[12:00:00 INFO]: " / "[12:00:00] [Server thread/INFO]: " prefixes and color codes. */
function body(line: string): string {
  return line.replace(/\u001b\[[0-9;]*m/g, '').replace(/§[0-9a-fk-or]/gi, '').replace(/^\[[^\]]*\]\s*(?:\[[^\]]*\]\s*)?:?\s*/, '').trim();
}

/** "[PluginName] message" (Bukkit/Paper) or "(modid) message"/"[modid/]" (mod loaders). */
function prefixSource(b: string): { source?: string; rest: string } {
  const m = /^\[([^\]]{2,40})\]\s*(.*)$/.exec(b) ?? /^\(([a-z0-9_-]{2,40})\)\s*(.*)$/.exec(b);
  return m ? { source: m[1]!.replace(/\s+v?\d[\w.+-]*$/, '').trim(), rest: m[2]! } : { rest: b };
}

/** Collect update notices from log text (pure; unit-tested). */
export function scanUpdateNotices(text: string): UpdateNotice[] {
  const lines = text.split(/\r?\n/);
  const out = new Map<string, UpdateNotice>();
  for (let i = 0; i < lines.length; i++) {
    const b = body(lines[i]!);
    if (!NOTICE.some((r) => r.test(b))) continue;
    if (NOT_A_NOTICE.test(b) && !/\bnot\b/i.test(b)) continue;
    let { source, rest } = prefixSource(b);
    if (!source) source = /paper|purpur|folia|spigot|this build|server version|versions? behind/i.test(b) ? 'server software' : 'unknown';
    // Banners spread the link/version over the next few lines from the same source.
    const block = [rest];
    for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
      const nb = prefixSource(body(lines[j]!));
      if ((nb.source ?? source) !== source || NOTICE.some((r) => r.test(nb.rest))) break;
      if (URL_RE.test(nb.rest) || VERSION_RE.test(nb.rest)) block.push(nb.rest);
      VERSION_RE.lastIndex = 0;
    }
    const joined = block.join(' | ');
    const key = source.toLowerCase();
    const prev = out.get(key);
    const url = URL_RE.exec(joined)?.[0]?.replace(/[.,;:]+$/, '');
    const versions = [...new Set([...joined.matchAll(VERSION_RE)].map((m) => m[1]!))];
    if (prev) { // keep one notice per source; merge details
      prev.url ??= url;
      prev.versions = [...new Set([...prev.versions, ...versions])];
      continue;
    }
    out.set(key, { source, message: maskIps(joined).slice(0, 300), url, versions });
  }
  return [...out.values()];
}

const nameKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Match a log prefix to an installed addon by name or id (prefixes like "EssentialsX" vs name "Essentials" too). */
export function matchAddon(source: string, addons: AddonInfo[]): AddonInfo | undefined {
  const k = nameKey(source);
  if (!k) return undefined;
  return (
    addons.find((a) => nameKey(a.name) === k || nameKey(a.id) === k) ??
    addons.find((a) => { const n = nameKey(a.name); return n.length >= 4 && (k.startsWith(n) || n.startsWith(k)); })
  );
}

/** Where does a link say the update comes from? */
export function classifyUrl(url: string | undefined): { source?: 'modrinth' | 'hangar'; project?: string; paid?: boolean | 'maybe'; site?: string } {
  if (!url) return {};
  let u: URL;
  try { u = new URL(url); } catch { return {}; }
  const host = u.hostname.replace(/^www\./, '');
  const parts = u.pathname.split('/').filter(Boolean);
  if (host === 'modrinth.com' && ['plugin', 'mod', 'project', 'datapack'].includes(parts[0] ?? '') && parts[1]) return { source: 'modrinth', project: parts[1], site: 'Modrinth' };
  if (host === 'hangar.papermc.io' && parts.length >= 2) return { source: 'hangar', project: parts[1], site: 'Hangar' };
  if (/(^|\.)builtbybit\.com$|(^|\.)mc-market\.org$|(^|\.)polymart\.org$/.test(host)) return { paid: true, site: host };
  if (/(^|\.)spigotmc\.org$/.test(host)) return { paid: 'maybe', site: 'SpigotMC' };
  return { site: host };
}

/**
 * Turn notices into update entries. `modrinthLatest` maps sha512 → latest compatible Modrinth version
 * (with project_id) for jars with no usable link.
 */
export function classifyNotices(
  notices: UpdateNotice[],
  addons: AddonInfo[],
  overrides: Record<string, Override> = {},
  modrinthLatest: Map<string, { projectId: string; version: string }> = new Map(),
): UpdateEntry[] {
  const ov = new Map(Object.entries(overrides).map(([k, v]) => [nameKey(k.replace(/\.jar$/i, '')), v]));
  return notices.map((n) => {
    const addon = n.source === 'server software' ? undefined : matchAddon(n.source, addons);
    const base = { name: addon?.name ?? n.source, file: addon?.file, installed: addon?.version, message: n.message, versionsMentioned: n.versions, url: n.url };
    const o = ov.get(nameKey(n.source)) ?? (addon ? ov.get(nameKey(addon.name)) ?? ov.get(nameKey(addon.file.split('/').pop()!.replace(/\.jar$/i, ''))) : undefined);

    if (o?.source === 'ignore') return { ...base, update: 'ignored' as const, how: 'Ignored by your overrides.' };
    if (o?.source === 'manual') return { ...base, url: o.url ?? n.url, update: 'manual' as const, paid: true, how: `Manual update (your override)${o.url ?? n.url ? `: ${o.url ?? n.url}` : ''}${o.note ? ` (${o.note})` : ''}` };
    if ((o?.source === 'modrinth' || o?.source === 'hangar') && o.project) return { ...base, update: 'auto' as const, source: o.source, project: o.project, how: `Auto-update from ${o.source} (${o.project}, your override).` };

    if (n.source === 'server software') {
      return { ...base, update: 'manual' as const, how: 'Server software (Paper/Purpur/...) update: change the version/build in the panel startup settings or reinstall the server jar. Back up first.' };
    }
    const c = classifyUrl(n.url);
    if (c.source && c.project) return { ...base, update: 'auto' as const, source: c.source, project: c.project, how: `Auto-update from ${c.site} (${c.project}).` };
    const byHash = addon?.sha512 ? modrinthLatest.get(addon.sha512) : undefined;
    if (byHash) return { ...base, update: 'auto' as const, source: 'modrinth' as const, project: byHash.projectId, how: `Auto-update from Modrinth (matched by file hash; latest ${byHash.version}).` };
    if (c.paid === true) return { ...base, update: 'manual' as const, paid: true, how: `PAID plugin on ${c.site}: download the update manually from your purchases${n.url ? `: ${n.url}` : ''}.` };
    if (c.paid === 'maybe') return { ...base, update: 'manual' as const, paid: 'maybe', how: `SpigotMC (may be premium): download manually${n.url ? `: ${n.url}` : ''}. Downloads are only automated from Modrinth/Hangar.` };
    return { ...base, update: 'manual' as const, how: `Manual update${n.url ? ` from ${c.site}: ${n.url}` : ' (no download link in the message, and not found on Modrinth by file hash)'}.` };
  });
}

// ---- finding the boot log ---------------------------------------------------------

/**
 * Find the log covering the last boot. latest.log rotates daily, so on a long-running server the boot lines
 * live in logs/<date>-<n>.log.gz. We probe file names around the boot date instead of listing logs/ (slow).
 */
export async function findBootLog(panel: Panel, uptimeMs: number, now = Date.now()): Promise<{ path: string; text: string; bootFound: boolean }> {
  const read = async (path: string) => {
    try {
      let b = await panel.readBytes(path);
      if (path.endsWith('.gz')) b = gunzipSync(b, { maxOutputLength: 64 * 1024 * 1024 });
      return new TextDecoder().decode(b);
    } catch (err: any) {
      if (err?.status === 404) return undefined;
      throw err;
    }
  };
  const fromLastBoot = (text: string) => {
    const lines = text.split(/\r?\n/);
    let idx = -1;
    for (let i = lines.length - 1; i >= 0; i--) if (BOOT_MARKER.test(lines[i]!)) { idx = i; break; }
    return idx < 0 ? undefined : lines.slice(idx).join('\n');
  };

  const latest = (await read('/logs/latest.log')) ?? '';
  const inLatest = fromLastBoot(latest);
  if (inLatest !== undefined || !uptimeMs) return { path: 'logs/latest.log', text: inLatest ?? latest, bootFound: inLatest !== undefined };

  // Boot day ± 1 (the server's time zone is unknown), newest first; highest -N first within a day.
  const boot = new Date(now - uptimeMs);
  const days = [1, 0, -1].map((d) => new Date(boot.getTime() + d * 86_400_000).toISOString().slice(0, 10));
  let reads = 0;
  for (const day of days) {
    const files: { p: string; t: string }[] = [];
    for (let n = 1; n <= 30 && reads < 20; n++, reads++) {
      const p = `/logs/${day}-${n}.log.gz`;
      const t = await read(p);
      if (t === undefined) break;
      files.push({ p, t });
    }
    for (const { p, t } of files.reverse()) {
      const section = fromLastBoot(t);
      if (section !== undefined) return { path: p.slice(1), text: `${section}\n${latest}`, bootFound: true };
    }
  }
  return { path: 'logs/latest.log', text: latest, bootFound: false };
}
