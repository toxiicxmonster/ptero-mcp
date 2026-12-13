// Settings file shared by the MCP server and the dashboard (written by the dashboard's setup wizard).
// Location: $PTERO_MCP_CONFIG, else %APPDATA%\ptero-mcp\config.json (Windows) or ~/.config/ptero-mcp/config.json.
// Environment variables always win over the file, so `claude mcp add -e READ_ONLY=false` still works.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { BACKUP_POLICIES, ConfigError } from './config.ts';

export const OverrideSchema = z.object({
  source: z.enum(['modrinth', 'hangar', 'spigotmc', 'manual', 'ignore']),
  project: z.string().max(100).optional().describe('Modrinth slug/id, Hangar slug or SpigotMC resource id (for those sources)'),
  url: z.string().url().optional().describe('Where to get updates manually (store page)'),
  note: z.string().max(300).optional(),
});
export type Override = z.infer<typeof OverrideSchema>;

export const SettingsSchema = z.object({
  panelUrl: z.string().optional(),
  clientKey: z.string().optional(),
  liveServerId: z.string().optional(),
  stagingServerId: z.string().optional(),
  readOnly: z.boolean().optional(),
  maxWritesPerSession: z.union([z.number().int().min(1).max(500), z.literal('unlimited')]).optional().describe('1-500, or "unlimited" for no cap'),
  backupPolicy: z.enum(BACKUP_POLICIES).optional().describe('Forced backups: every-change (default), once-per-session or off'),
  backupRotate: z.boolean().optional().describe('When the backup cap is full, delete the oldest unlocked backup before a forced backup'),
  allowInsecureHttp: z.boolean().optional(),
  allowReadServerProperties: z.boolean().optional().describe('Let read_file read server.properties (secrets redacted; never written)'),
  allowEditServerProperties: z.boolean().optional().describe('Let set_server_property change motd, max-players and other safe keys'),
  localUploadDir: z.string().optional().describe('Absolute folder on this PC that upload_plugin may read plugin jars from'),
  bugReportsFile: z.string().optional().describe('Server path of a JSON-lines bug report file (one report per line, with an id); enables bug_reports'),
  updates: z
    .object({
      checkIntervalHours: z.number().min(0).max(168).optional().describe('0 = only on demand'),
      discordWebhook: z.string().optional().describe('Staff/dev channel: update reports and post_update channel "dev"'),
      publicWebhook: z.string().optional().describe('Public channel: only hand-written posts via post_update channel "public"; never automatic reports'),
      overrides: z.record(z.string(), OverrideSchema).optional().describe('Keyed by plugin/mod name or jar file name'),
    })
    .optional(),
  dashboard: z.object({ port: z.number().int().min(1024).max(65535).optional() }).optional(),
});
export type Settings = z.infer<typeof SettingsSchema>;

export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PTERO_MCP_CONFIG?.trim()) return env.PTERO_MCP_CONFIG.trim();
  const base = process.platform === 'win32' ? env.APPDATA || join(homedir(), 'AppData', 'Roaming') : env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'ptero-mcp', 'config.json');
}

export function readSettings(path = settingsPath()): Settings {
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new ConfigError(`Settings file ${path} is not valid JSON.`);
  }
  const parsed = SettingsSchema.safeParse(raw);
  if (!parsed.success) throw new ConfigError(`Settings file ${path} is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return parsed.data;
}

/** Write atomically, readable only by the current user where the OS supports it (the file holds the API key). */
export function writeSettings(s: Settings, path = settingsPath()): void {
  const valid = SettingsSchema.parse(s);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(valid, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch { /* not supported on Windows; the file lives in the user's own profile */ }
}

/** Environment for loadConfig(): settings-file values as defaults, real environment variables on top. */
export function mergedEnv(s: Settings, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const fromFile: Record<string, string | undefined> = {
    PTERO_URL: s.panelUrl,
    PTERO_CLIENT_KEY: s.clientKey,
    LIVE_SERVER_ID: s.liveServerId,
    STAGING_SERVER_ID: s.stagingServerId,
    READ_ONLY: s.readOnly === undefined ? undefined : String(s.readOnly),
    MAX_WRITES_PER_SESSION: s.maxWritesPerSession === undefined ? undefined : String(s.maxWritesPerSession),
    BACKUP_POLICY: s.backupPolicy,
    BACKUP_ROTATE: s.backupRotate === undefined ? undefined : String(s.backupRotate),
    ALLOW_INSECURE_HTTP: s.allowInsecureHttp === undefined ? undefined : String(s.allowInsecureHttp),
    ALLOW_EDIT_SERVER_PROPERTIES: s.allowEditServerProperties === undefined ? undefined : String(s.allowEditServerProperties),
    ALLOW_READ_SERVER_PROPERTIES: s.allowReadServerProperties === undefined ? undefined : String(s.allowReadServerProperties),
    LOCAL_UPLOAD_DIR: s.localUploadDir,
    BUG_REPORTS_FILE: s.bugReportsFile,
  };
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(fromFile)) if (v !== undefined && v !== '') out[k] = v;
  for (const [k, v] of Object.entries(env)) if (v !== undefined && v !== '') out[k] = v;
  return out;
}
