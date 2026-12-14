// Configuration from environment variables. Fails fast with a clear message.

import { isAbsolute } from 'node:path';

export type ServerName = 'live' | 'staging';

/** When the forced backup before a change runs (owner setting; never a tool argument). */
export const BACKUP_POLICIES = ['every-change', 'once-per-session', 'off'] as const;
export type BackupPolicy = (typeof BACKUP_POLICIES)[number];

export interface Config {
  panelUrl: string; // e.g. https://panel.example.com (no trailing slash)
  clientKey: string; // ptlc_...
  servers: { live: string; staging?: string }; // short server identifiers; staging is optional but recommended
  readOnly: boolean;
  maxWritesPerSession: number; // MAX_WRITES_PER_SESSION, default 20; "unlimited" = Infinity (no cap)
  backupPolicy: BackupPolicy; // BACKUP_POLICY, default every-change (see BACKUP_POLICIES)
  backupRotate: boolean; // BACKUP_ROTATE, default false: when the cap is full, delete the oldest unlocked backup first
  allowReadServerProperties: boolean; // ALLOW_READ_SERVER_PROPERTIES, default false (read-only, secrets redacted)
  allowEditServerProperties: boolean; // ALLOW_EDIT_SERVER_PROPERTIES, default false (set_server_property; implies read)
  auditLogPath?: string; // AUDIT_LOG, default <repo>/audit.jsonl
  localUploadDir?: string; // LOCAL_UPLOAD_DIR: absolute folder upload_plugin may read jars from; unset = no upload_plugin
  bugReportsFile?: string; // BUG_REPORTS_FILE: server path of a JSON-lines bug report file; unset = no bug_reports tool
}

export class ConfigError extends Error {}

const REQUIRED = ['PTERO_URL', 'PTERO_CLIENT_KEY', 'LIVE_SERVER_ID'] as const;
const PLACEHOLDER = /x{6,}|^y{8}$|example.com/i;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const missing = REQUIRED.filter((k) => !env[k]?.trim());
  if (missing.length > 0) {
    throw new ConfigError(`Missing required environment variable(s): ${missing.join(', ')}. See .env.example.`);
  }
  const get = (k: (typeof REQUIRED)[number]) => env[k]!.trim();
  const staging = env.STAGING_SERVER_ID?.trim() || undefined;
  const placeholders: string[] = REQUIRED.filter((k) => PLACEHOLDER.test(get(k)));
  if (staging && PLACEHOLDER.test(staging)) placeholders.push('STAGING_SERVER_ID (set it or remove the line)');
  if (placeholders.length > 0) {
    throw new ConfigError(`Still set to the .env.example placeholder: ${placeholders.join(', ')}. Fill in your real values.`);
  }

  let url: URL;
  try {
    url = new URL(get('PTERO_URL'));
  } catch {
    throw new ConfigError('PTERO_URL is not a valid URL.');
  }
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const allowHttp = isLocal || env.ALLOW_INSECURE_HTTP?.trim().toLowerCase() === 'true';
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new ConfigError(
      'PTERO_URL must use https://. For a panel on a private network without TLS, set ALLOW_INSECURE_HTTP=true ' +
        '(the API key is then sent unencrypted).',
    );
  }

  const clientKey = get('PTERO_CLIENT_KEY');
  if (!clientKey.startsWith('ptlc_')) {
    throw new ConfigError('PTERO_CLIENT_KEY must be a Client API key (starts with "ptlc_"). Application keys (ptla_) are not supported.');
  }

  const live = get('LIVE_SERVER_ID');
  if (live === staging) {
    throw new ConfigError('LIVE_SERVER_ID and STAGING_SERVER_ID must be different servers.');
  }
  for (const [name, id] of [['LIVE_SERVER_ID', live], ['STAGING_SERVER_ID', staging]] as const) {
    if (id !== undefined && !/^[a-zA-Z0-9-]+$/.test(id)) throw new ConfigError(`${name} contains unexpected characters.`);
  }

  const ro = (env.READ_ONLY ?? 'true').trim().toLowerCase();
  if (ro !== 'true' && ro !== 'false') {
    throw new ConfigError('READ_ONLY must be "true" or "false" (default true).');
  }

  const maxWrites = parseMaxWrites(env.MAX_WRITES_PER_SESSION);
  const backupPolicy = parseBackupPolicy(env.BACKUP_POLICY);

  const localUploadDir = env.LOCAL_UPLOAD_DIR?.trim() || undefined;
  const bugReportsFile = env.BUG_REPORTS_FILE?.trim() || undefined;
  if (bugReportsFile && !/^\/?[A-Za-z0-9_./ -]+\.jsonl$/.test(bugReportsFile)) throw new ConfigError('BUG_REPORTS_FILE must be a server path to a .jsonl file, e.g. /plugins/MyPlugin/bug-reports.jsonl.');
  if (localUploadDir && !isAbsolute(localUploadDir)) throw new ConfigError('LOCAL_UPLOAD_DIR must be an absolute folder path.');

  return {
    panelUrl: url.origin + url.pathname.replace(/\/+$/, ''),
    clientKey,
    servers: staging ? { live, staging } : { live },
    readOnly: ro !== 'false',
    maxWritesPerSession: maxWrites,
    backupPolicy,
    backupRotate: env.BACKUP_ROTATE?.trim().toLowerCase() === 'true',
    allowEditServerProperties: env.ALLOW_EDIT_SERVER_PROPERTIES?.trim().toLowerCase() === 'true',
    allowReadServerProperties: ['ALLOW_READ_SERVER_PROPERTIES', 'ALLOW_EDIT_SERVER_PROPERTIES'].some((k) => env[k]?.trim().toLowerCase() === 'true'),
    auditLogPath: env.AUDIT_LOG?.trim() || undefined,
    localUploadDir,
    bugReportsFile,
  };
}

/**
 * BACKUP_POLICY: when installs, uploads, updates, removals, restarts and promotions take their forced backup.
 * every-change (default): before each one. once-per-session: before the first one per server in an MCP session.
 * off: never (the owner's choice). Blank means the default.
 */
export function parseBackupPolicy(raw: string | undefined): BackupPolicy {
  const v = raw?.trim().toLowerCase() ?? '';
  if (v === '') return 'every-change';
  if ((BACKUP_POLICIES as readonly string[]).includes(v)) return v as BackupPolicy;
  throw new ConfigError(`BACKUP_POLICY must be one of: ${BACKUP_POLICIES.join(', ')} (default every-change).`);
}

/** MAX_WRITES_PER_SESSION: a whole number from 1 to 500, or "unlimited" (no cap). Blank means the default, 20. */
export function parseMaxWrites(raw: string | number | undefined): number {
  const v = typeof raw === 'number' ? String(raw) : raw?.trim() ?? '';
  if (v === '') return 20;
  if (v.toLowerCase() === 'unlimited') return Infinity;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 500) {
    throw new ConfigError('MAX_WRITES_PER_SESSION must be a whole number from 1 to 500, or "unlimited" (default 20).');
  }
  return n;
}
