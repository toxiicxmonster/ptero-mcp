// Guardrails. Every rule here is enforced in code; tool descriptions only repeat them.
// Do not loosen these without updating CLAUDE.md and the tests in test/guards.test.ts.

import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

/** A refusal: the request was understood and deliberately not carried out. */
export class GuardError extends Error {}

// ---- paths ---------------------------------------------------------------------

/** Normalize a user-supplied server path to "/a/b". Refuses traversal, absolute host paths and odd characters. */
export function normalizePath(input: string): string {
  if (typeof input !== 'string' || input.trim() === '') throw new GuardError('Path is empty.');
  if (/[\0\r\n]/.test(input)) throw new GuardError('Path contains control characters.');
  if (/^[a-zA-Z]:/.test(input)) throw new GuardError('Paths are relative to the server root, not drive letters.');
  const parts = input.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) throw new GuardError('Path traversal ("..") is not allowed.');
  if (parts.length === 0) throw new GuardError('Path points at the server root.');
  return posix.normalize('/' + parts.join('/'));
}

const ALWAYS_REFUSED_FILES = /^(server\.properties|ops\.json|whitelist\.json|banned-[^/]*\.json)$/i;

/** True for world/, world_nether/, world_the_end/, world.old/, world-backup/ ... */
const isWorldDir = (segment: string) => /^world([._-].*)?$/i.test(segment);

/** Paths that are never read or written: worlds, operator/ban/whitelist lists and server.properties (holds RCON password). */
export function assertNotProtected(path: string): void {
  const parts = path.split('/').filter(Boolean);
  if (parts[0] !== undefined && isWorldDir(parts[0])) {
    throw new GuardError(`Refused: ${path} is inside a world folder. World data is never read or written by this tool.`);
  }
  const base = parts.at(-1) ?? '';
  if (ALWAYS_REFUSED_FILES.test(base)) {
    throw new GuardError(`Refused: ${base} is protected (server.properties, ops.json, whitelist.json and banned-*.json are never accessed).`);
  }
}

/**
 * Normalize and check a path for reading. `allowServerProperties` (the owner's ALLOW_READ_SERVER_PROPERTIES
 * setting, never a tool argument) unlocks reading the root server.properties only; callers must redact secrets.
 */
export function readablePath(input: string, opts: { allowServerProperties?: boolean } = {}): string {
  const p = normalizePath(input);
  if (opts.allowServerProperties && p.toLowerCase() === '/server.properties') return p;
  try {
    assertNotProtected(p);
  } catch (err) {
    if (p.toLowerCase() === '/server.properties') {
      throw new GuardError('Refused: server.properties can only be read when the server owner sets ALLOW_READ_SERVER_PROPERTIES=true (secrets are still redacted). It is never written.');
    }
    throw err;
  }
  return p;
}

const CONFIG_EXT = /\.(ya?ml|json5?|toml|properties|conf|cfg|hocon|snbt|txt|mcmeta)$/i;
const ROOT_CONFIG_FILES = new Set(['bukkit.yml', 'spigot.yml', 'paper-global.yml', 'paper-world-defaults.yml', 'purpur.yml']);

/**
 * Normalize and check a path for write_file / promote_file (text configs).
 * Allowed: config/**, defaultconfigs/**, datapacks/**, config files inside plugins/<name>/**,
 * and the root files bukkit.yml, spigot.yml, paper-global.yml, paper-world-defaults.yml, purpur.yml.
 * Never: any .jar, anything protected.
 */
export function writablePath(input: string): string {
  const p = normalizePath(input);
  assertNotProtected(p);
  const parts = p.split('/').filter(Boolean);
  if (/\.jar$/i.test(p)) throw new GuardError('Refused: jar files are never written with write_file. Use install_addon.');
  const top = parts[0]!;
  if (parts.length === 1 && ROOT_CONFIG_FILES.has(top)) return p;
  if (['config', 'defaultconfigs', 'datapacks'].includes(top) && parts.length >= 2) return p;
  if (top === 'plugins' && parts.length >= 3 && CONFIG_EXT.test(p)) return p; // plugins/<name>/.../file.yml
  throw new GuardError(
    `Refused: ${p} is outside the writable areas (config/, defaultconfigs/, datapacks/, config files in plugins/<name>/, ` +
      'bukkit.yml, spigot.yml, paper-global.yml, paper-world-defaults.yml, purpur.yml).',
  );
}

/** A top-level addon jar: plugins/X.jar or mods/X.jar. Returns { dir, name, path }. */
export function addonJarPath(input: string): { dir: 'plugins' | 'mods'; name: string; path: string } {
  const p = normalizePath(input);
  const m = /^\/(plugins|mods)\/([^/]+\.jar)$/i.exec(p);
  if (!m) throw new GuardError(`Refused: ${p} is not a jar directly inside plugins/ or mods/.`);
  return { dir: m[1]!.toLowerCase() as 'plugins' | 'mods', name: m[2]!, path: p };
}

/** A safe jar file name (no directories), as used when uploading a downloaded addon. */
export function safeJarName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._+()-]{0,150}\.jar$/.test(name)) throw new GuardError(`Refused: unsafe file name "${name}".`);
  return name;
}

// ---- console commands ----------------------------------------------------------

const BLOCKED_FIRST_WORDS = new Set(['stop', 'restart', 'reload', 'rl', 'op', 'deop', 'ban', 'ban-ip']);

/**
 * Throws for commands that are blocked. Returns the cleaned command: no leading slash, except that WorldEdit's
 * double-slash commands (`//pos1`) keep both slashes, because the server console strips one. The blocklist is
 * always checked against the command with every leading slash removed, so `//stop` is refused like `stop`.
 */
export function checkCommand(input: string): string {
  if (typeof input !== 'string') throw new GuardError('Command must be a string.');
  if (/[\r\n\0]/.test(input)) throw new GuardError('Refused: commands must be a single line.');
  const trimmed = input.trim().replace(/\s+/g, ' ');
  const bare = trimmed.replace(/^\/+/, '');
  const cmd = trimmed.startsWith('//') && bare !== '' ? `//${bare}` : bare;
  if (bare === '') throw new GuardError('Command is empty.');
  if (cmd.length > 256) throw new GuardError('Refused: command is longer than 256 characters.');
  const words = bare.toLowerCase().split(' ');
  const first = words[0]!.replace(/^[a-z0-9_.-]+:/, ''); // minecraft:stop -> stop, essentials:ban -> ban
  const why = (c: string) => new GuardError(`Refused: "${c}" is blocked (stop, restart, reload, op, deop, ban, whitelist off and execute are never sent).`);
  if (BLOCKED_FIRST_WORDS.has(first)) throw why(first);
  if (first.startsWith('execute')) throw why('execute');
  if (first === 'whitelist' && words[1] === 'off') throw why('whitelist off');
  return cmd;
}

// ---- secrets in config files ---------------------------------------------------

export const REDACTION_MARKER = '<redacted by ptero-mcp>';
const SECRET_KEY = /(token|password|passwd|secret|api[-_]?key|private[-_]?key|webhook|license[-_]?key)/i;

/** Hide values of secret-looking keys in yml/properties/json/toml text so they never reach the model. */
export function redactConfigSecrets(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      // key: value | key=value | "key": "value" | key = "value"
      const m = /^(\s*-?\s*["']?([A-Za-z0-9_.-]+)["']?\s*[:=]\s*)(.+?)(,?)(\r?)$/.exec(line);
      if (!m || !SECRET_KEY.test(m[2]!)) return line;
      const value = m[3]!.trim();
      if (value === '' || value === '{' || value === '[' || /^["']{2}$/.test(value)) return line;
      return `${m[1]}"${REDACTION_MARKER}"${m[4]}${m[5]}`;
    })
    .join('\n');
}

// ---- session limits ------------------------------------------------------------

export class SessionLimits {
  private writes = 0;
  private lastPower = 0;
  readonly maxWrites: number;
  readonly powerCooldownMs: number;
  private readonly now: () => number;

  constructor(maxWrites: number, powerCooldownMs = 30_000, now: () => number = Date.now) {
    this.maxWrites = maxWrites;
    this.powerCooldownMs = powerCooldownMs;
    this.now = now;
  }

  /** Call before every mutation that actually executes. */
  useWrite(): void {
    if (this.writes >= this.maxWrites) {
      throw new GuardError(`Refused: the per-session write cap (${this.maxWrites}) is reached. Restart the MCP server to reset it, or raise MAX_WRITES_PER_SESSION (a number up to 500, or "unlimited").`);
    }
    this.writes++;
  }

  /** Call before a power action; throws if the previous one was less than the cooldown ago. */
  checkPower(): void {
    const wait = this.lastPower + this.powerCooldownMs - this.now();
    if (this.lastPower > 0 && wait > 0) {
      throw new GuardError(`Refused: power actions have a ${this.powerCooldownMs / 1000}s cooldown. Try again in ${Math.ceil(wait / 1000)}s.`);
    }
  }

  markPower(): void {
    this.lastPower = this.now();
  }

  get writesUsed(): number {
    return this.writes;
  }

  /** "3/20", or "3 (unlimited)" when there is no cap. */
  get usage(): string {
    return Number.isFinite(this.maxWrites) ? `${this.writes}/${this.maxWrites}` : `${this.writes} (unlimited)`;
  }
}

// ---- audit log -----------------------------------------------------------------

export type AuditOutcome = 'attempted' | 'preview' | 'refused' | 'completed' | 'failed';

export interface AuditEntry {
  tool: string;
  server?: string;
  serverId?: string;
  outcome: AuditOutcome;
  args?: Record<string, unknown>;
  detail?: string;
}

/** Append-only JSON-lines audit log. File contents are logged as length + sha256, never verbatim. */
export class AuditLog {
  private readonly file: string;
  private readonly redact: (s: string) => string;

  constructor(file: string, redact: (s: string) => string) {
    this.file = file;
    this.redact = redact;
  }

  write(entry: AuditEntry): void {
    const args = entry.args ? summarizeArgs(entry.args) : undefined;
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry, args });
    try {
      appendFileSync(this.file, this.redact(line) + '\n', { encoding: 'utf8' });
    } catch (err) {
      process.stderr.write(this.redact(`[audit] could not write ${this.file}: ${String(err)}`) + '\n');
    }
  }
}

function summarizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'content' && typeof v === 'string') {
      out[k] = { chars: v.length, sha256: createHash('sha256').update(v).digest('hex') };
    } else {
      out[k] = v;
    }
  }
  return out;
}
