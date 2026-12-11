// Install planning shared by install_addon, update_addons and the dashboard.
// planInstall() only reads (marketplace + server); applyInstall() writes and must run inside a guarded,
// audited mutation (tools.ts mutate() or the dashboard's equivalent).

import { createHash } from 'node:crypto';
import { readAddon, type AddonInfo } from './addons.ts';
import { GuardError } from './guards.ts';
import type { Marketplace, ResolvedAddon, Source } from './marketplace.ts';
import type { Panel } from './panel.ts';
import { addonDirFor, type PlatformInfo } from './platform.ts';

export interface InstallPlan {
  dir: 'plugins' | 'mods';
  resolved: ResolvedAddon;
  bytes: Uint8Array;
  info: AddonInfo;
  replaces: AddonInfo[]; // existing jars of the same addon, moved to disabled/
  same?: AddonInfo; // already installed at this version: nothing to do
}

/** Resolve, download and verify an addon, and work out what it replaces. Changes nothing on the server. */
export async function planInstall(
  market: Marketplace,
  platform: PlatformInfo,
  existingByDir: { plugins?: AddonInfo[]; mods?: AddonInfo[] },
  project: string,
  opts: { version?: string; source?: Source; preferPre?: boolean } = {},
): Promise<InstallPlan> {
  const dir = addonDirFor(platform.platform);
  if (!dir) throw new GuardError(`Refused: detected platform is "${platform.platform}", which has no plugins/ or mods/ folder to install into.`);
  const resolved = await market.resolve(project, platform.platform, platform.mcVersion, opts);
  const bytes = await market.download(resolved);
  const info = readAddon(`${dir}/${resolved.fileName}`, bytes);
  if (!resolved.hash && info.kind !== 'paper-plugin' && info.kind !== 'bukkit-plugin') {
    throw new GuardError(`Refused: the file ${resolved.source === 'spigotmc' ? 'SpigotMC' : resolved.source} served for ${resolved.projectName} is not a Paper/Bukkit plugin jar.`);
  }
  if (resolved.expectedPlugin && info.name !== resolved.expectedPlugin) {
    throw new GuardError(`Refused: the jar from ${resolved.source} is the plugin "${info.name}", not ${resolved.expectedPlugin}.`);
  }
  const existing = existingByDir[dir] ?? [];
  const target = `${dir}/${resolved.fileName}`;
  const same = existing.find((a) => (a.id === info.id || a.file === target) && a.version === info.version);
  const replaces = existing.filter((a) => (a.id === info.id || a.file === target) && a !== same);
  return { dir, resolved, bytes, info, replaces, same };
}

/**
 * Plan an upload of an owner-supplied plugin jar (upload_plugin). The caller has already checked the
 * file's SHA-256 against the hash the owner gave. It must be a Paper/Bukkit plugin, and the server must
 * have a plugins/ folder. Minecraft versions are not checked: a local jar carries no marketplace data.
 */
export function planLocalUpload(
  platform: PlatformInfo,
  existingByDir: { plugins?: AddonInfo[]; mods?: AddonInfo[] },
  fileName: string,
  bytes: Uint8Array,
  sha256: string,
): InstallPlan {
  if (addonDirFor(platform.platform) !== 'plugins') throw new GuardError(`Refused: upload_plugin only installs Paper/Bukkit plugins, and this server is "${platform.platform}".`);
  const info = readAddon(`plugins/${fileName}`, bytes);
  if (info.kind !== 'paper-plugin' && info.kind !== 'bukkit-plugin') throw new GuardError(`Refused: ${fileName} is not a Paper/Bukkit plugin jar (no plugin.yml or paper-plugin.yml).`);
  const resolved: ResolvedAddon = {
    source: 'local', project: info.id, projectName: info.name, version: info.version, fileName, url: '',
    size: bytes.length, hash: { algorithm: 'sha256', value: sha256 }, loaders: [], gameVersions: [], requiredDependencies: [],
  };
  const existing = existingByDir.plugins ?? [];
  const target = `plugins/${fileName}`;
  const same = existing.find((a) => (a.id === info.id || a.file === target) && a.version === info.version);
  const replaces = existing.filter((a) => (a.id === info.id || a.file === target) && a !== same);
  return { dir: 'plugins', resolved, bytes, info, replaces, same };
}

export function describePlan(p: InstallPlan, serverName: string, backupFirst: boolean): string {
  return [
    `${p.resolved.projectName} ${p.resolved.version}${p.resolved.channel && p.resolved.channel !== 'release' ? ` (${p.resolved.channel.toUpperCase()}: no stable release supports this server)` : ''} from ${p.resolved.source === 'local' ? 'a local file' : p.resolved.source} → ${p.dir}/${p.resolved.fileName} on ${serverName}`,
    p.resolved.source === 'local'
      ? `OWNER-SUPPLIED file from LOCAL_UPLOAD_DIR: its sha256 matches the hash given (${p.resolved.hash!.value.slice(0, 16)}…). It is the ${p.info.name} plugin; Minecraft versions are not checked (no marketplace data).`
      : p.resolved.hash
      ? `Verified ${p.resolved.hash.algorithm}: ${p.resolved.hash.value.slice(0, 16)}…; supports ${p.resolved.loaders.join('/')} on ${p.resolved.gameVersions.slice(-4).join(', ')}`
      : p.resolved.source === 'essentialsx-ci'
        ? `UNVERIFIED: EssentialsX dev build (${p.resolved.project}) from its own CI, which publishes no file hash (downloaded sha256: ${createHash('sha256').update(p.bytes).digest('hex').slice(0, 16)}…). It is the ${p.info.name} plugin; dev builds carry the newest Minecraft support but are not stable releases.`
        : p.resolved.source === 'github'
        ? `UNVERIFIED: this GitHub release publishes no file hash (downloaded sha256: ${createHash('sha256').update(p.bytes).digest('hex').slice(0, 16)}…). It is a ${p.info.name} plugin jar from ${p.resolved.project}; Minecraft versions are not listed (not checked against this server).`
        : `UNVERIFIED: SpigotMC publishes no file hash (downloaded sha256: ${createHash('sha256').update(p.bytes).digest('hex').slice(0, 16)}…). Author-tested versions: ${p.resolved.gameVersions.slice(-4).join(', ') || 'none listed'} (not checked against this server).`,
    p.replaces.length ? `Replaces (moved to ${p.dir}/disabled/): ${p.replaces.map((r) => `${r.file} (${r.version})`).join(', ')}` : 'Replaces: nothing',
    p.resolved.requiredDependencies.length ? `Required dependencies (not installed automatically): ${p.resolved.requiredDependencies.join(', ')}` : '',
    backupFirst ? 'A full backup is created first; nothing is changed if it fails.' : '',
  ].filter(Boolean).join('\n');
}

/** Move old jars to disabled/ and upload the new one. Returns the steps taken. */
export async function applyInstall(panel: Panel, p: InstallPlan): Promise<string[]> {
  const steps: string[] = [];
  for (const r of p.replaces) {
    if (r.file !== `${p.dir}/${p.resolved.fileName}`) steps.push(`Moved ${r.file} → ${await disableJar(panel, p.dir, r.file.split('/')[1]!)}`);
  }
  await panel.upload(`/${p.dir}`, p.resolved.fileName, p.bytes);
  steps.push(`Uploaded ${p.dir}/${p.resolved.fileName}`);
  return steps;
}

/** Move a jar into <dir>/disabled/ (never delete). Returns the new path. */
export async function disableJar(panel: Panel, dir: 'plugins' | 'mods', name: string): Promise<string> {
  const disabled = await panel.listDirIfExists(`/${dir}/disabled`);
  if (disabled.length === 0) await panel.createFolder(`/${dir}`, 'disabled').catch(() => undefined);
  let dest = name;
  if (disabled.some((e) => e.name === dest)) dest = name.replace(/\.jar$/i, `.${Date.now()}.jar`);
  await panel.rename(`/${dir}`, name, `disabled/${dest}`);
  return `${dir}/disabled/${dest}`;
}
