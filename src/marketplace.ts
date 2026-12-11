// Resolve and download addons from Modrinth, Hangar, SpigotMC (through Spiget; free resources, no hash), GeyserMC (Geyser and Floodgate
// only), GitHub releases (allowlisted projects only, see GITHUB_PROJECTS) or EssentialsX's own CI (EssentialsX modules only,
// on request with version "dev") ONLY. No arbitrary URLs: the download host must be on the allowlist, and the file hash the source's
// API reports must match.

import { createHash } from 'node:crypto';
import { GuardError, safeJarName } from './guards.ts';
import { COMPATIBLE_LOADERS, type Platform } from './platform.ts';

// 'local' is never resolved here: it marks an owner-supplied jar uploaded by upload_plugin (see install.ts).
export type Source = 'modrinth' | 'hangar' | 'geysermc' | 'spigotmc' | 'github' | 'essentialsx-ci' | 'local';

/** GeyserMC projects we may fetch from download.geysermc.org, and their Hangar slugs (used for MC-version metadata). */
export const GEYSERMC_PROJECTS: Record<string, string> = { geyser: 'Geyser', floodgate: 'Floodgate' };

/**
 * Projects we may fetch from their official GitHub releases (approved by the owner on 2026-12-03), because they are
 * published nowhere else we trust. Key: lowercased project name. name: shown to people. plugin: the exact plugin.yml
 * name the jar must carry (NuVotifier registers itself as "Votifier" for compatibility). asset: which release jar to take
 * (default: the first .jar). ci: the job on EssentialsX's Jenkins (ci.ender.zone) that also builds it, for version "dev".
 * EssentialsX (approved by the owner on 2026-12-03): its website, essentialsx.net, links stable releases to GitHub and
 * dev builds to ci.ender.zone; dev builds support new Minecraft versions before a stable release does.
 */
export const GITHUB_PROJECTS: Record<string, { repo: string; name: string; plugin: string; asset?: RegExp; ci?: string }> = {
  nuvotifier: { repo: 'NuVotifier/NuVotifier', name: 'NuVotifier', plugin: 'Votifier' },
  ...Object.fromEntries(
    ['', 'Chat', 'Spawn', 'AntiBuild', 'Discord', 'DiscordLink', 'GeoIP', 'Protect', 'XMPP'].map((m) => [
      `essentialsx${m.toLowerCase()}`,
      { repo: 'EssentialsX/Essentials', name: `EssentialsX${m}`, plugin: `Essentials${m}`, asset: new RegExp(`^EssentialsX${m}-\\d[^/]*\\.jar$`), ci: 'EssentialsX' },
    ]),
  ),
};

export interface MarketplaceOptions {
  modrinthApi?: string;
  hangarApi?: string;
  geysermcApi?: string;
  spigetApi?: string;
  githubApi?: string;
  essentialsxCi?: string;
  allowedDownloadHosts?: string[];
  timeoutMs?: number;
  maxBytes?: number;
}

export interface ResolvedAddon {
  source: Source;
  project: string;
  projectName: string;
  version: string;
  channel?: 'release' | 'beta' | 'alpha';
  fileName: string;
  url: string;
  size?: number;
  /** Missing only for SpigotMC and digest-less GitHub releases: such installs are labelled UNVERIFIED. */
  hash?: { algorithm: 'sha512' | 'sha1' | 'sha256'; value: string };
  loaders: string[];
  gameVersions: string[];
  requiredDependencies: string[];
  /** GitHub: the plugin.yml name the downloaded jar must have. */
  expectedPlugin?: string;
}

const DEFAULTS = {
  modrinthApi: 'https://api.modrinth.com/v2',
  hangarApi: 'https://hangar.papermc.io/api/v1',
  geysermcApi: 'https://download.geysermc.org/v2',
  spigetApi: 'https://api.spiget.org/v2',
  githubApi: 'https://api.github.com',
  essentialsxCi: 'https://ci.ender.zone',
  allowedDownloadHosts: ['cdn.modrinth.com', 'hangarcdn.papermc.io', 'hangar.papermc.io', 'download.geysermc.org', 'api.spiget.org', 'cdn.spiget.org',
    'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'ci.ender.zone'],
};

export class Marketplace {
  private readonly modrinthApi: string;
  private readonly hangarApi: string;
  private readonly geysermcApi: string;
  private readonly spigetApi: string;
  private readonly githubApi: string;
  private readonly essentialsxCi: string;
  private readonly allowedHosts: Set<string>;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(opts: MarketplaceOptions = {}) {
    this.modrinthApi = opts.modrinthApi ?? DEFAULTS.modrinthApi;
    this.hangarApi = opts.hangarApi ?? DEFAULTS.hangarApi;
    this.geysermcApi = opts.geysermcApi ?? DEFAULTS.geysermcApi;
    this.spigetApi = opts.spigetApi ?? DEFAULTS.spigetApi;
    this.githubApi = opts.githubApi ?? DEFAULTS.githubApi;
    this.essentialsxCi = opts.essentialsxCi ?? DEFAULTS.essentialsxCi;
    this.allowedHosts = new Set(opts.allowedDownloadHosts ?? DEFAULTS.allowedDownloadHosts);
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxBytes = opts.maxBytes ?? 100 * 1024 * 1024;
  }

  /**
   * Find the newest (or the requested) version of `project` that runs on this platform and MC version.
   * Throws GuardError when the project exists but no version matches.
   */
  async resolve(project: string, platform: Platform, mcVersion: string | undefined, opts: { version?: string; source?: Source; preferPre?: boolean } = {}): Promise<ResolvedAddon> {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(project)) throw new GuardError('Project must be a Modrinth/Hangar slug, a SpigotMC resource name or id (letters, digits, - _ .).');
    const loaders = COMPATIBLE_LOADERS[platform];
    if (loaders.length === 0) throw new GuardError(`Refused: the server platform is "${platform}", which cannot load plugins or mods.`);
    if (!mcVersion) throw new GuardError('Refused: the Minecraft version could not be detected, so compatibility cannot be checked.');

    const geyser = GEYSERMC_PROJECTS[project.toLowerCase()] !== undefined;
    // Geyser/Floodgate: GeyserMC's own site first (it has the newest builds), then the marketplaces.
    const github = GITHUB_PROJECTS[project.toLowerCase()] !== undefined;
    // GitHub-only projects: the marketplaces first (in case they move there), then their official GitHub releases.
    const ci = GITHUB_PROJECTS[project.toLowerCase()]?.ci !== undefined;
    // version "dev": EssentialsX's CI build, only for EssentialsX modules and only when asked for.
    if (opts.version === 'dev' && !ci) throw new GuardError('Refused: version "dev" is only offered for EssentialsX modules (from EssentialsX\'s own CI).');
    const sources: Source[] = opts.version === 'dev' ? ['essentialsx-ci']
      : opts.source ? [opts.source] : geyser ? ['geysermc', 'modrinth', 'hangar'] : github ? ['modrinth', 'hangar', 'github'] : ['modrinth', 'hangar', 'spigotmc'];
    const notFound: string[] = [];
    let incompatible: GuardError | undefined;
    for (const source of sources) {
      if (source === 'hangar' && !loaders.includes('paper')) {
        if (opts.source === 'hangar') throw new GuardError(`Refused: Hangar only hosts Paper plugins; this server is ${platform}.`);
        continue;
      }
      if (source === 'geysermc' && (!geyser || !loaders.includes('spigot') || opts.version)) {
        if (opts.source === 'geysermc') throw new GuardError('Refused: GeyserMC downloads are only used for the latest Geyser/Floodgate on Paper/Spigot servers.');
        continue;
      }
      if (source === 'github' && (!github || !loaders.includes('spigot'))) {
        if (opts.source === 'github') throw new GuardError(`Refused: GitHub downloads are only used for ${Object.values(GITHUB_PROJECTS).map((p) => p.name).join(', ')} on Paper/Spigot servers.`);
        continue;
      }
      if (source === 'spigotmc' && !loaders.includes('spigot')) {
        if (opts.source === 'spigotmc') throw new GuardError(`Refused: SpigotMC only hosts Spigot/Paper plugins; this server is ${platform}.`);
        continue;
      }
      try {
        const r = source === 'spigotmc' ? await this.resolveSpigot(project, opts.version)
          : source === 'modrinth' ? await this.resolveModrinth(project, loaders, mcVersion, opts.version, opts.preferPre)
          : source === 'hangar' ? await this.resolveHangar(project, mcVersion, opts.version)
          : source === 'github' ? await this.resolveGitHub(project.toLowerCase(), opts.version)
          : source === 'essentialsx-ci' ? await this.resolveEssentialsXCi(project.toLowerCase())
          : await this.resolveGeyserMC(project.toLowerCase(), mcVersion);
        if (r) return r;
        notFound.push(source);
      } catch (err) {
        // A source that has the project but no compatible file: remember why, and try the next source.
        if (!(err instanceof GuardError) || opts.source) throw err;
        incompatible ??= err;
      }
    }
    throw incompatible ?? new GuardError(`Project "${project}" was not found on ${notFound.join(' or ')}.`);
  }

  /**
   * A free SpigotMC resource through Spiget (the public SpigotMC API mirror), by resource id or exact name.
   * SpigotMC publishes no file hash and its "tested versions" are typed in by authors, so the result is
   * UNVERIFIED (no hash) and the tested versions are shown, not enforced. Premium and externally hosted
   * resources are refused: they can only be downloaded by hand.
   */
  private async resolveSpigot(project: string, wanted?: string): Promise<ResolvedAddon | undefined> {
    let res: any;
    if (/^\d+$/.test(project)) res = await this.json(`${this.spigetApi}/resources/${project}`);
    else {
      const key = (s: string) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const hits = (await this.json(`${this.spigetApi}/search/resources/${encodeURIComponent(project)}?field=name&size=10&sort=-downloads`)) ?? [];
      res = Array.isArray(hits) ? hits.find((h: any) => key(h.name) === key(project)) : undefined;
    }
    if (!res?.id) return undefined;
    const page = `https://www.spigotmc.org/resources/${res.id}/`;
    if (res.premium) throw new GuardError(`Refused: ${res.name} is a PREMIUM SpigotMC resource. Buy and download it yourself: ${page}`);
    if (res.external || (res.file?.type && res.file.type !== '.jar')) throw new GuardError(`Refused: ${res.name} is not hosted on SpigotMC as a jar (it links elsewhere). Download it yourself: ${page}`);
    const latest = await this.json(`${this.spigetApi}/resources/${res.id}/versions/latest`);
    const version = String(latest?.name ?? '?');
    if (wanted && wanted !== version) throw new GuardError(`Refused: SpigotMC downloads only offer the latest version of ${res.name} (${version}).`);
    const base = String(res.name).replace(/[^A-Za-z0-9._-]+/g, '') || `spigot-${res.id}`;
    return {
      source: 'spigotmc', project: String(res.id), projectName: res.name, version, channel: 'release',
      fileName: safeJarName(`${base}-${version.replace(/[^A-Za-z0-9._-]+/g, '')}.jar`),
      url: `${this.spigetApi}/resources/${res.id}/download`, loaders: ['spigot', 'paper'],
      gameVersions: Array.isArray(res.testedVersions) ? res.testedVersions : [], requiredDependencies: [],
    };
  }

  /**
   * An allowlisted project's official GitHub release (latest, or the tag asked for). The first .jar asset is used. GitHub's
   * published sha256 digest is verified when the release has one; older releases have none, so those installs are
   * UNVERIFIED and planInstall requires a Paper/Bukkit plugin jar with exactly the expected plugin name.
   */
  private async resolveGitHub(project: string, wanted?: string): Promise<ResolvedAddon | undefined> {
    const p = GITHUB_PROJECTS[project];
    if (!p) return undefined;
    const rel = await this.json(`${this.githubApi}/repos/${p.repo}/releases/${wanted ? `tags/${encodeURIComponent(wanted)}` : 'latest'}`);
    if (!rel?.tag_name) return undefined;
    if (rel.draft || rel.prerelease) throw new GuardError(`Refused: ${p.name} ${rel.tag_name} is a draft or pre-release.`);
    const asset = (rel.assets ?? []).find((a: any) => (p.asset ?? /\.jar$/i).test(a.name ?? ''));
    if (!asset?.browser_download_url) throw new GuardError(`Refused: ${p.name} ${rel.tag_name} has no .jar on its GitHub release.`);
    const digest = /^sha256:([0-9a-f]{64})$/i.exec(String(asset.digest ?? ''));
    const version = String(rel.tag_name).replace(/^v/i, '');
    return {
      source: 'github', project: p.repo, projectName: p.name, version, channel: 'release',
      fileName: safeJarName(`${p.name}-${version.replace(/[^A-Za-z0-9._-]+/g, '')}.jar`),
      url: asset.browser_download_url, size: asset.size,
      ...(digest ? { hash: { algorithm: 'sha256' as const, value: digest[1]! } } : {}),
      loaders: ['spigot', 'paper'], gameVersions: [], requiredDependencies: [], expectedPlugin: p.plugin,
    };
  }

  /**
   * The newest successful EssentialsX dev build from its Jenkins (the "dev builds" on essentialsx.net). Jenkins
   * publishes no file hash, so these installs are UNVERIFIED; planInstall requires the expected plugin name.
   */
  private async resolveEssentialsXCi(project: string): Promise<ResolvedAddon | undefined> {
    const p = GITHUB_PROJECTS[project];
    if (!p?.ci || !p.asset) return undefined;
    const job = `${this.essentialsxCi}/job/${encodeURIComponent(p.ci)}`;
    const build = await this.json(`${job}/lastSuccessfulBuild/api/json?tree=number,artifacts%5BfileName,relativePath%5D`);
    if (!build?.number) return undefined;
    const art = (build.artifacts ?? []).find((a: any) => p.asset!.test(a.fileName ?? ''));
    if (!art?.relativePath) throw new GuardError(`Refused: EssentialsX dev build #${build.number} has no ${p.name} jar.`);
    const version = String(art.fileName).replace(/^[A-Za-z]+-/, '').replace(/\.jar$/i, '');
    return {
      source: 'essentialsx-ci', project: `${p.ci} #${build.number}`, projectName: p.name, version, channel: 'release',
      fileName: safeJarName(String(art.fileName)),
      url: `${job}/${build.number}/artifact/${String(art.relativePath).split('/').map(encodeURIComponent).join('/')}`,
      loaders: ['spigot', 'paper'], gameVersions: [], requiredDependencies: [], expectedPlugin: p.plugin,
    };
  }

  /**
   * Latest Geyser/Floodgate build from GeyserMC's download API (published SHA-256 per file). That API does not
   * say which Minecraft versions a build supports, so compatibility comes from the same project's Hangar metadata.
   */
  private async resolveGeyserMC(project: string, mc: string): Promise<ResolvedAddon | undefined> {
    const hangarSlug = GEYSERMC_PROJECTS[project];
    if (!hangarSlug) return undefined;
    const build = await this.json(`${this.geysermcApi}/projects/${project}/versions/latest/builds/latest`);
    const file = build?.downloads?.spigot;
    if (!build?.version || !build?.build || !file?.name || !file?.sha256) return undefined;
    const hangar = await this.json(`${this.hangarApi}/projects/${hangarSlug}/versions?limit=5&platform=PAPER`);
    const supported: string[] = [...new Set((hangar?.result ?? []).flatMap((v: any) => v.platformDependencies?.PAPER ?? []))] as string[];
    if (!supported.includes(mc)) {
      throw new GuardError(`Refused: ${build.project_name ?? project} ${build.version} is not listed for Minecraft ${mc} (GeyserMC/Hangar list ${supported.slice(-5).join(', ') || '?'}).`);
    }
    return {
      source: 'geysermc', project, projectName: build.project_name ?? hangarSlug, version: `${build.version}-b${build.build}`, channel: 'release',
      fileName: safeJarName(file.name),
      url: `${this.geysermcApi}/projects/${project}/versions/${encodeURIComponent(build.version)}/builds/${build.build}/downloads/spigot`,
      hash: { algorithm: 'sha256', value: file.sha256 }, loaders: ['spigot', 'paper'], gameVersions: supported, requiredDependencies: [],
    };
  }

  private async resolveModrinth(slug: string, loaders: string[], mc: string, wanted?: string, preferPre = false): Promise<ResolvedAddon | undefined> {
    const proj = await this.json(`${this.modrinthApi}/project/${encodeURIComponent(slug)}`);
    if (!proj) return undefined;
    // Ask Modrinth to filter (popular projects have thousands of versions); compatibility is re-checked below anyway.
    const base = `${this.modrinthApi}/project/${encodeURIComponent(slug)}/version?include_changelog=false`;
    const filtered: any[] = (await this.json(`${base}&loaders=${encodeURIComponent(JSON.stringify(loaders))}&game_versions=${encodeURIComponent(JSON.stringify([mc]))}`)) ?? [];
    const pick = (v: any) => !wanted || v.version_number === wanted || v.id === wanted || v.name === wanted;
    const compatible = filtered.filter(pick).filter((v) => (v.loaders ?? []).some((l: string) => loaders.includes(l)) && (v.game_versions ?? []).includes(mc));
    // Prefer stable releases; take a beta/alpha only when it was asked for by version or nothing stable fits.
    // preferPre (an update of an installed beta/snapshot): the newest of any channel, so it is never swapped for an older release.
    const ok = preferPre ? compatible[0] : compatible.find((v) => !v.version_type || v.version_type === 'release') ?? compatible[0];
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
    if (!this.allowedHosts.has(url.host)) throw new GuardError(`Refused: download host ${url.host} is not an allowed marketplace host.`);
    if (addon.size !== undefined && addon.size > this.maxBytes) throw new GuardError(`Refused: file is larger than ${this.maxBytes} bytes.`);
    const res = await this.fetchRetry(url, { redirect: 'manual' }, this.timeoutMs * 4, 'bytes');
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || !this.allowedHosts.has(new URL(loc, url).host)) throw new GuardError('Refused: download redirected off the allowed marketplace hosts.');
      return this.download({ ...addon, url: new URL(loc, url).toString() });
    }
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    const bytes = res.body as Uint8Array;
    if (bytes.length > this.maxBytes) throw new GuardError(`Refused: file is larger than ${this.maxBytes} bytes.`);
    if (!addon.hash) {
      if (addon.source !== 'spigotmc' && addon.source !== 'github' && addon.source !== 'essentialsx-ci') throw new GuardError(`Refused: ${addon.source} did not provide a file hash.`);
      return bytes; // SpigotMC / digest-less GitHub: planInstall checks it is a real plugin jar and the preview says UNVERIFIED.
    }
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
    }, this.timeoutMs, 'text');
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`${new URL(url).host} returned HTTP ${res.status}`);
    try {
      return JSON.parse(res.body as string);
    } catch {
      throw new Error(`${new URL(url).host} returned invalid JSON`);
    }
  }

  /**
   * fetch with a timeout and up to `retries` retries on timeouts, network errors, 429 and 5xx.
   * The body is read inside the retry loop too, because the timeout also covers a slow body.
   * Every marketplace request is a lookup or download (the POSTs are hash lookups), so retrying is safe.
   */
  private async fetchRetry(url: string | URL, init: RequestInit, timeoutMs: number, read: 'text' | 'bytes', retries = 3): Promise<{ status: number; ok: boolean; headers: Headers; body: string | Uint8Array }> {
    const host = new URL(url).host;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        if ((res.status === 429 || res.status >= 500) && attempt < retries) {
          await res.body?.cancel();
          await sleep(backoff(attempt, Number(res.headers.get('retry-after'))));
          continue;
        }
        const body = res.status >= 300 && res.status < 400 ? '' : read === 'bytes' ? new Uint8Array(await res.arrayBuffer()) : await res.text();
        return { status: res.status, ok: res.ok, headers: res.headers, body };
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
