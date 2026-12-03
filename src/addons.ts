// Read addon metadata from plugin and mod jars.

import { createHash } from 'node:crypto';
import { Zip } from './zip.ts';

export type AddonKind = 'bukkit-plugin' | 'paper-plugin' | 'fabric-mod' | 'quilt-mod' | 'forge-mod' | 'neoforge-mod' | 'unknown';

export interface AddonInfo {
  file: string;
  kind: AddonKind;
  id: string; // plugin name or mod id, lowercased, for matching across servers/versions
  name: string;
  version: string;
  main?: string; // plugin main class (used to attribute stack traces)
  packages?: string[]; // package prefixes that belong to this addon
  sha1?: string; // of the whole jar (Modrinth looks files up by hash)
  sha512?: string;
  error?: string;
}

/** Parse addon metadata from jar bytes, plus the jar hashes. Never throws: unreadable jars come back as kind "unknown". */
export function readAddon(file: string, bytes: Uint8Array): AddonInfo {
  return {
    ...parseAddon(file, bytes),
    sha1: createHash('sha1').update(bytes).digest('hex'),
    sha512: createHash('sha512').update(bytes).digest('hex'),
  };
}

function parseAddon(file: string, bytes: Uint8Array): AddonInfo {
  const fallback: AddonInfo = { file, kind: 'unknown', id: baseName(file).toLowerCase(), name: baseName(file), version: '?' };
  let zip: Zip;
  try {
    zip = new Zip(bytes);
  } catch (err) {
    return { ...fallback, error: (err as Error).message };
  }
  try {
    const manifestVersion = () => /^Implementation-Version:\s*(.+)$/m.exec(zip.text('META-INF/MANIFEST.MF') ?? '')?.[1]?.trim();

    for (const [entry, kind] of [['paper-plugin.yml', 'paper-plugin'], ['plugin.yml', 'bukkit-plugin']] as const) {
      const yml = zip.text(entry);
      if (yml === undefined) continue;
      const name = yamlScalar(yml, 'name') ?? fallback.name;
      const main = yamlScalar(yml, 'main');
      return {
        file, kind, id: name.toLowerCase(), name, version: yamlScalar(yml, 'version') ?? '?', main,
        packages: main ? [main.split('.').slice(0, -1).join('.')] : undefined,
      };
    }

    const quilt = zip.text('quilt.mod.json');
    if (quilt !== undefined) {
      const j = JSON.parse(quilt);
      const ql = j.quilt_loader ?? {};
      return { file, kind: 'quilt-mod', id: String(ql.id ?? fallback.id).toLowerCase(), name: ql.metadata?.name ?? ql.id ?? fallback.name, version: String(ql.version ?? '?') };
    }

    const fabric = zip.text('fabric.mod.json');
    if (fabric !== undefined) {
      const j = JSON.parse(fabric.replace(/^﻿/, ''));
      const entrypoints = Object.values(j.entrypoints ?? {}).flat().map((e: any) => (typeof e === 'string' ? e : e?.value)).filter(Boolean) as string[];
      return {
        file, kind: 'fabric-mod', id: String(j.id ?? fallback.id).toLowerCase(), name: j.name ?? j.id ?? fallback.name, version: String(j.version ?? '?'),
        packages: packagesOf(entrypoints),
      };
    }

    for (const [entry, kind] of [['META-INF/neoforge.mods.toml', 'neoforge-mod'], ['META-INF/mods.toml', 'forge-mod']] as const) {
      const toml = zip.text(entry);
      if (toml === undefined) continue;
      const mod = firstTomlMod(toml);
      let version = mod.version ?? '?';
      if (version.includes('${file.jarVersion}')) version = manifestVersion() ?? version;
      const id = (mod.modId ?? fallback.id).toLowerCase();
      return { file, kind, id, name: mod.displayName ?? mod.modId ?? fallback.name, version };
    }
    return { ...fallback, version: manifestVersion() ?? '?' };
  } catch (err) {
    return { ...fallback, error: `could not parse metadata: ${(err as Error).message}` };
  }
}

const baseName = (file: string) => file.replace(/^.*\//, '').replace(/\.jar$/i, '');

/** Read a top-level scalar from simple YAML (`key: value`), stripping quotes and comments. */
export function yamlScalar(yml: string, key: string): string | undefined {
  const m = new RegExp(`^${key}:[ \\t]*(.+?)[ \\t]*$`, 'm').exec(yml);
  if (!m) return undefined;
  let v = m[1]!;
  const q = v[0];
  if (q === '"' || q === "'") {
    const end = v.indexOf(q, 1);
    v = end > 0 ? v.slice(1, end) : v.slice(1);
  } else {
    v = v.replace(/\s+#.*$/, '');
  }
  return v.trim() || undefined;
}

/** The first [[mods]] table of a (neo)forge mods.toml. */
function firstTomlMod(toml: string): { modId?: string; version?: string; displayName?: string } {
  const block = toml.split(/^\s*\[\[mods\]\]\s*$/m)[1]?.split(/^\s*\[/m)[0] ?? '';
  const get = (k: string) => new RegExp(`^\\s*${k}\\s*=\\s*["']([^"']*)["']`, 'm').exec(block)?.[1];
  return { modId: get('modId'), version: get('version'), displayName: get('displayName') };
}

function packagesOf(classNames: string[]): string[] | undefined {
  const pk = [...new Set(classNames.map((c) => c.split('::')[0]!.split('.').slice(0, -1).join('.')).filter(Boolean))];
  return pk.length ? pk : undefined;
}
