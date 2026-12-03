// Resolve and download addons from Modrinth or Hangar ONLY. No arbitrary URLs: the download host must be
// one of the marketplace CDNs, and the file hash the marketplace API reports must match.

import { createHash } from 'node:crypto';
import { GuardError, safeJarName } from './guards.ts';
import { COMPATIBLE_LOADERS, type Platform } from './platform.ts';

export interface MarketplaceOptions {
  modrinthApi?: string;
  hangarApi?: string;
  allowedDownloadHosts?: string[];
  timeoutMs?: number;
  maxBytes?: number;
}

export interface ResolvedAddon {
  source: 'modrinth' | 'hangar';
  project: string;
  projectName: string;
  version: string;
  channel?: 'release' | 'beta' | 'alpha';
  fileName: string;
  url: string;
  size?: number;
  hash: { algorithm: 'sha512' | 'sha1' | 'sha256'; value: string };
  loaders: string[];
  gameVersions: string[];
  requiredDependencies: string[];
}

const DEFAULTS = {
  modrinthApi: 'https://api.modrinth.com/v2',
  hangarApi: 'https://hangar.papermc.io/api/v1',
  allowedDownloadHosts: ['cdn.modrinth.com', 'hangarcdn.papermc.io', 'hangar.papermc.io'],
};

export class Marketplace {
  private readonly modrinthApi: string;
  private readonly hangarApi: string;
  private readonly allowedHosts: Set<string>;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(opts: MarketplaceOptions = {}) {
    this.modrinthApi = opts.modrinthApi ?? DEFAULTS.modrinthApi;
    this.hangarApi = opts.hangarApi ?? DEFAULTS.hangarApi;
    this.allowedHosts = new Set(opts.allowedDownloadHosts ?? DEFAULTS.allowedDownloadHosts);
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxBytes = opts.maxBytes ?? 100 * 1024 * 1024;
  }

  /**
   * Find the newest (or the requested) version of `project` that runs on this platform and MC version.
   * Throws GuardError when the project exists but no version matches.
   */
  async resolve(project: string, platform: Platform, mcVersion: string | undefined, opts: { version?: string; source?: 'modrinth' | 'hangar' } = {}): Promise<ResolvedAddon> {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(project)) throw new GuardError('Project must be a Modrinth or Hangar slug (letters, digits, - _ .).');
    const loaders = COMPATIBLE_LOADERS[platform];
    if (loaders.length === 0) throw new GuardError(`Refused: the server platform is "${platform}", which cannot load plugins or mods.`);
    if (!mcVersion) throw new GuardError('Refused: the Minecraft version could not be detected, so compatibility cannot be checked.');

    const sources = opts.source ? [opts.source] : (['modrinth', 'hangar'] as const);
    const notFound: string[] = [];
    for (const source of sources) {
      if (source === 'hangar' && !loaders.includes('paper')) {
        if (opts.source === 'hangar') throw new GuardError(`Refused: Hangar only hosts Paper plugins; this server is ${platform}.`);
        continue;
      }
      const r = source === 'modrinth' ? await this.resolveModrinth(project, loaders, mcVersion, opts.version) : await this.resolveHangar(project, mcVersion, opts.version);
      if (r) return r;
      notFound.push(source);
    }
    throw new GuardError(`Project "${project}" was not found on ${notFound.join(' or ')}.`);
  }

  private async resolveModrinth(slug: string, loaders: string[], mc: string, wanted?: string): Promise<ResolvedAddon | undefined> {
    const proj = await this.json(`${this.modrinthApi}/project/${encodeURIComponent(slug)}`);
    if (!proj) return undefined;
    // Ask Modrinth to filter (popular projects have thousands of versions); compatibility is re-checked below anyway.
    const base = `${this.modrinthApi}/project/${encodeURIComponent(slug)}/version?include_changelog=false`;
    const filtered: any[] = (await this.json(`${base}&loaders=${encodeURIComponent(JSON.stringify(loaders))}&game_versions=${encodeURIComponent(JSON.stringify([mc]))}`)) ?? [];
    const pick = (v: any) => !wanted || v.version_number === wanted || v.id === wanted || v.name === wanted;
    const compatible = filtered.filter(pick).filter((v) => (v.loaders ?? []).some((l: string) => loaders.includes(l)) && (v.game_versions ?? []).includes(mc));
    // Prefer stable releases; take a beta/alpha only when it was asked for by version or nothing stable fits.
    const ok = compatible.find((v) => !v.version_type || v.version_type === 'release') ?? compatible[0];
    if (!ok) {
      // Only now fetch the unfiltered list, to explain the refusal.
      const candidates = ((await this.json(base)) ?? []).filter(pick);
      if (candidates.length === 0) throw new GuardError(`Refused: ${slug} has no version "${wanted}" on Modrinth.`);
      const v = candidates[0];
      throw new GuardError(
        `Refused: ${slug} ${wanted ? `version ${wanted}` : '(no version)'} does not match this server ` +
          `(needs loader ${loaders.join('/')} and Minecraft ${mc}; ${wanted ? 'that version supports' : 'latest supports'} ` +
          `${(v?.loaders ?? []).join('/') || '?'} on ${(v?.game_versions ?? []).slice(-5).join(', ') || '?'}).`,
      );
    }
    const file = (ok.files ?? []).find((f: any) => f.primary) ?? ok.files?.[0];
    if (!file) throw new GuardError(`Refused: ${slug} ${ok.version_number} has no downloadable file.`);
    const hash = file.hashes?.sha512 ? { algorithm: 'sha512' as const, value: file.hashes.sha512 } : file.hashes?.sha1 ? { algorithm: 'sha1' as const, value: file.hashes.sha1 } : undefined;
    if (!hash) throw new GuardError(`Refused: Modrinth did not provide a hash for ${file.filename}.`);
    return {
      source: 'modrinth', project: slug, projectName: proj.title ?? slug, version: ok.version_number, channel: ok.version_type ?? 'release', fileName: safeJarName(file.filename),
      url: file.url, size: file.size, hash, loaders: ok.loaders ?? [], gameVersions: ok.game_versions ?? [],
      requiredDependencies: (ok.dependencies ?? []).filter((d: any) => d.dependency_type === 'required').map((d: any) => d.project_id ?? d.version_id).filter(Boolean),
    };
  }

  private async resolveHangar(slug: string, mc: string, wanted?: string): Promise<ResolvedAddon | undefined> {
    const proj = await this.json(`${this.hangarApi}/projects/${encodeURIComponent(slug)}`);
    if (!proj) return undefined;
    const list = await this.json(`${this.hangarApi}/projects/${encodeURIComponent(slug)}/versions?limit=25&platform=PAPER`);
    const versions: any[] = list?.result ?? [];
    const candidates = versions.filter((v) => !wanted || v.name === wanted);
    if (candidates.length === 0) throw new GuardError(`Refused: ${slug} has no version "${wanted}" on Hangar.`);
    const ok = candidates.find((v) => (v.platformDependencies?.PAPER ?? []).includes(mc));
    if (!ok) {
      throw new GuardError(
        `Refused: ${slug} ${wanted ?? '(latest)'} does not support Minecraft ${mc} on Hangar ` +
          `(supports ${(candidates[0]?.platformDependencies?.PAPER ?? []).slice(-5).join(', ') || '?'}).`,
      );
    }
    const dl = ok.downloads?.PAPER;
    if (!dl?.downloadUrl || dl.externalUrl) throw new GuardError(`Refused: ${slug} ${ok.name} is hosted externally; only Hangar-hosted files are installed.`);
    if (!dl.fileInfo?.sha256Hash) throw new GuardError(`Refused: Hangar did not provide a hash for ${slug} ${ok.name}.`);
    return {
      source: 'hangar', project: slug, projectName: proj.name ?? slug, version: ok.name, fileName: safeJarName(dl.fileInfo.name),
      url: dl.downloadUrl, size: dl.fileInfo.sizeBytes, hash: { algorithm: 'sha256', value: dl.fileInfo.sha256Hash },
      loaders: ['paper'], gameVersions: ok.platformDependencies?.PAPER ?? [],
      requiredDependencies: (ok.pluginDependencies?.PAPER ?? []).filter((d: any) => d.required).map((d: any) => d.name),
    };
  }

  /** Download a resolved addon and verify host, size and hash. */
  async download(addon: ResolvedAddon): Promise<Uint8Array> {
    const url = new URL(addon.url);
    if (!this.allowedHosts.has(url.host)) throw new GuardError(`Refused: download host ${url.host} is not a Modrinth/Hangar CDN.`);
    if (addon.size !== undefined && addon.size > this.maxBytes) throw new GuardError(`Refused: file is larger than ${this.maxBytes} bytes.`);
    const res = await this.fetchRetry(url, { redirect: 'manual' }, this.timeoutMs * 4);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || !this.allowedHosts.has(new URL(loc, url).host)) throw new GuardError('Refused: download redirected off the marketplace CDN.');
      return this.download({ ...addon, url: new URL(loc, url).toString() });
    }
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > this.maxBytes) throw new GuardError(`Refused: file is larger than ${this.maxBytes} bytes.`);
    const actual = createHash(addon.hash.algorithm).update(bytes).digest('hex');
    if (actual.toLowerCase() !== addon.hash.value.toLowerCase()) {
      throw new GuardError(`Refused: ${addon.hash.algorithm} of the downloaded file does not match the hash ${addon.source} reports.`);
    }
    return bytes;
  }

  // ---- update lookups (read-only) ----

  /** Modrinth versions for installed files, by sha512: { current, latest } where latest matches loaders + MC version. */
  async modrinthByHash(sha512s: string[], loaders: string[], mc: string): Promise<Map<string, { current: any; latest?: any }>> {
    const out = new Map<string, { current: any; latest?: any }>();
    if (sha512s.length === 0) return out;
    const current = (await this.json(`${this.modrinthApi}/version_files`, { hashes: sha512s, algorithm: 'sha512' })) ?? {};
    const known = sha512s.filter((h) => current[h]);
    const latest = known.length
      ? ((await this.json(`${this.modrinthApi}/version_files/update`, { hashes: known, algorithm: 'sha512', loaders, game_versions: [mc] })) ?? {})
      : {};
    for (const h of known) out.set(h, { current: current[h], latest: latest[h] });
    return out;
  }

  private async json(url: string, postBody?: unknown): Promise<any> {
    const res = await this.fetchRetry(url, {
      method: postBody ? 'POST' : 'GET',
      body: postBody ? JSON.stringify(postBody) : undefined,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'ptero-mcp (github.com/toxiicxmonster/ptero-mcp)',
        ...(postBody ? { 'Content-Type': 'application/json' } : {}),
      },
    }, this.timeoutMs);
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`${new URL(url).host} returned HTTP ${res.status}`);
    return res.json();
  }

  /**
   * fetch with a timeout and up to `retries` retries on timeouts, network errors, 429 and 5xx.
   * Every marketplace request is a lookup or download (the POSTs are hash lookups), so retrying is safe.
   */
  private async fetchRetry(url: string | URL, init: RequestInit, timeoutMs: number, retries = 3): Promise<Response> {
    const host = new URL(url).host;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        if ((res.status === 429 || res.status >= 500) && attempt < retries) {
          await res.body?.cancel();
          await sleep(backoff(attempt, Number(res.headers.get('retry-after'))));
          continue;
        }
        return res;
      } catch (err) {
        if (attempt >= retries) {
          const why = err instanceof Error && err.name === 'TimeoutError' ? `timed out after ${timeoutMs / 1000}s` : String(err instanceof Error ? err.message : err);
          throw new Error(`${host} ${why} (${retries + 1} attempts)`);
        }
        await sleep(backoff(attempt));
      }
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Exponential backoff with jitter; honours Retry-After (seconds) up to 30s. */
const backoff = (attempt: number, retryAfterS = 0) =>
  retryAfterS > 0 ? Math.min(retryAfterS * 1000, 30_000) : Math.round(1000 * 2 ** attempt * (0.75 + Math.random() * 0.5));
