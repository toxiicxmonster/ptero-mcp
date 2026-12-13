// Per-server operations on the Pterodactyl Client API. Endpoints are documented in docs/pterodactyl-api.md.
// This layer does no guarding of its own: callers (tools.ts) must check paths and commands first.

import { PteroError, type PteroClient } from './api.ts';

export interface FileEntry {
  name: string;
  size: number;
  is_file: boolean;
  is_symlink?: boolean;
  modified_at?: string;
}

export interface Backup {
  uuid: string;
  name: string;
  is_successful: boolean;
  is_locked: boolean;
  checksum: string | null;
  bytes: number;
  created_at: string;
  completed_at: string | null;
  /** Set by backupAndWait when some status polls failed (network/5xx) before the backup was seen finished. */
  pollErrors?: number;
}

export interface ServerDetails {
  name: string;
  eggName?: string;
  dockerImage?: string;
  invocation?: string;
  backupLimit?: number;
  sftpHost?: string;
  allocation?: { host: string; port: number };
  limits?: Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const unwrap = <T>(item: any): T => (item?.attributes ?? item) as T;

export class Panel {
  readonly api: PteroClient;
  readonly id: string;

  constructor(api: PteroClient, id: string) {
    this.api = api;
    this.id = id;
  }

  private get base() {
    return `/servers/${encodeURIComponent(this.id)}`;
  }

  // ---- read ----

  async details(): Promise<ServerDetails> {
    const r = await this.api.get(this.base, { include: 'egg,allocations' });
    const a = r.data?.attributes ?? {};
    const allocs: any[] = (a.relationships?.allocations?.data ?? []).map(unwrap);
    const def = allocs.find((x) => x.is_default) ?? allocs[0];
    const sftpHost: string | undefined = a.sftp_details?.ip;
    let allocation: ServerDetails['allocation'];
    if (def) {
      const ip = def.ip_alias || def.ip;
      const host = !ip || ip === '0.0.0.0' || ip === '::' ? sftpHost : ip;
      if (host) allocation = { host, port: Number(def.port) };
    }
    return {
      name: a.name,
      eggName: a.relationships?.egg?.attributes?.name,
      dockerImage: a.docker_image,
      invocation: a.invocation,
      backupLimit: a.feature_limits?.backups,
      sftpHost,
      allocation,
      limits: a.limits,
    };
  }

  async resources(): Promise<{ state: string; memory_bytes: number; cpu_absolute: number; disk_bytes: number; uptime: number }> {
    const r = await this.api.get(`${this.base}/resources`);
    const a = r.data?.attributes ?? {};
    return { state: a.current_state, ...(a.resources ?? {}) };
  }

  async startupVariables(): Promise<Record<string, string>> {
    const r = await this.api.get(`${this.base}/startup`);
    const out: Record<string, string> = {};
    for (const v of (r.data?.data ?? []).map(unwrap) as any[]) out[v.env_variable] = String(v.server_value ?? v.default_value ?? '');
    return out;
  }

  async listDir(dir: string): Promise<FileEntry[]> {
    const r = await this.api.get(`${this.base}/files/list`, { directory: dir });
    return (r.data?.data ?? []).map(unwrap);
  }

  /** List a directory, or [] if it does not exist. */
  async listDirIfExists(dir: string): Promise<FileEntry[]> {
    try {
      return await this.listDir(dir);
    } catch (err) {
      if (await this.missing(dir, err)) return [];
      throw err;
    }
  }

  /**
   * Does a file or folder exist? Decided by listing the parent folder, because Pterodactyl 2.0 answers
   * reads of missing files with HTTP 500 (DaemonConnectionException) instead of 404.
   */
  async exists(path: string): Promise<boolean> {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    if (!name) return true;
    const parent = '/' + parts.join('/');
    try {
      return (await this.listDir(parent)).some((e) => e.name === name);
    } catch (err) {
      if (await this.missing(parent, err)) return false;
      throw err;
    }
  }

  /** After a failed request on `path`: true if the path simply does not exist (404, or a 2.0-style 400/500 for a missing path). */
  private async missing(path: string, err: unknown): Promise<boolean> {
    const status = (err as { status?: number })?.status;
    if (status === 404) return true;
    if ((status === 400 || status === 500) && path !== '/') return !(await this.exists(path));
    return false;
  }

  /**
   * Read a file's bytes. The contents endpoint is capped at the panel's file-editor size
   * (400 FileSizeTooLargeException), so larger files (big plugin jars) go through the signed Wings download.
   */
  async readBytes(path: string, sizeHint?: number): Promise<Uint8Array> {
    try {
      const r = await this.api.get<Uint8Array>(`${this.base}/files/contents`, { file: path }, 'bytes');
      return r.data;
    } catch (err) {
      if (!(err instanceof PteroError && err.status === 400 && /FileSizeTooLarge/i.test(err.message))) throw err;
      return this.download(path, sizeHint);
    }
  }

  /**
   * Download through the signed Wings URL (no size cap; the API key is not sent to Wings).
   * A signed URL works once: Wings answers 404 to a second use, even if the first transfer was cut off. So the
   * transfer itself is never retried on the same URL; each attempt asks the panel for a fresh one. The timeout
   * grows with the file size (sizeHint, from the folder listing), because Wings can be slow (~1 MB/s seen live).
   */
  async download(path: string, sizeHint?: number): Promise<Uint8Array> {
    const attempts = 3;
    const timeoutMs = Math.max(120_000, Math.ceil((sizeHint ?? 0) / 250_000) * 1000 + 60_000);
    for (let attempt = 1; ; attempt++) {
      const r = await this.api.get(`${this.base}/files/download`, { file: path });
      const url: string | undefined = r.data?.attributes?.url;
      if (!url) throw new Error('Panel did not return a download URL.');
      try {
        return (await this.api.signed<Uint8Array>('GET', url, { as: 'bytes', retries: 0, timeoutMs })).data;
      } catch (err) {
        const retryable = err instanceof PteroError && (err.network || (err.status ?? 0) >= 500);
        if (!retryable || attempt >= attempts) throw err;
        await sleep(1000 * attempt);
      }
    }
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readBytes(path));
  }

  /** Read a file, or undefined if it does not exist. */
  async readBytesIfExists(path: string): Promise<Uint8Array | undefined> {
    try {
      return await this.readBytes(path);
    } catch (err) {
      if (await this.missing(path, err)) return undefined;
      throw err;
    }
  }

  async readTextIfExists(path: string): Promise<string | undefined> {
    const b = await this.readBytesIfExists(path);
    return b === undefined ? undefined : new TextDecoder().decode(b);
  }

  // ---- write ----

  async writeText(path: string, content: string): Promise<void> {
    await this.api.request('POST', `${this.base}/files/write`, { query: { file: path }, body: content, as: 'text' });
  }

  /** Upload binary files into a directory through the signed Wings upload URL. */
  async upload(directory: string, fileName: string, bytes: Uint8Array): Promise<void> {
    const r = await this.api.get(`${this.base}/files/upload`);
    const url = new URL(r.data?.attributes?.url);
    url.searchParams.set('directory', directory);
    const form = new FormData();
    form.append('files', new Blob([bytes as BlobPart]), fileName);
    await this.api.signed('POST', url.toString(), { body: form, as: 'text' });
  }

  async createFolder(root: string, name: string): Promise<void> {
    await this.api.request('POST', `${this.base}/files/create-folder`, { body: { root, name }, as: 'text' });
  }

  async rename(root: string, from: string, to: string): Promise<void> {
    await this.api.request('PUT', `${this.base}/files/rename`, { body: { root, files: [{ from, to }] }, as: 'text' });
  }

  async sendCommand(command: string): Promise<void> {
    await this.api.request('POST', `${this.base}/command`, { body: { command }, as: 'text' });
  }

  async power(signal: 'start' | 'stop' | 'restart' | 'kill'): Promise<void> {
    await this.api.request('POST', `${this.base}/power`, { body: { signal }, as: 'text' });
  }

  // ---- backups ----

  async listBackups(): Promise<Backup[]> {
    const r = await this.api.get(`${this.base}/backups`, { per_page: '100' });
    return (r.data?.data ?? []).map(unwrap);
  }

  /** Delete one backup. Only used by the owner's opt-in backup rotation (BACKUP_ROTATE), never by a tool directly. */
  async deleteBackup(uuid: string): Promise<void> {
    await this.api.request('DELETE', `${this.base}/backups/${encodeURIComponent(uuid)}`, { as: 'text' });
  }

  async getBackup(uuid: string): Promise<Backup> {
    const r = await this.api.get(`${this.base}/backups/${encodeURIComponent(uuid)}`);
    return unwrap(r.data);
  }

  /**
   * Create a backup and wait until it finishes. Throws if the cap is reached, the backup fails,
   * or it does not finish within timeoutMs. Never deletes or rotates existing backups.
   */
  async backupAndWait(name: string, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<Backup> {
    const timeoutMs = opts.timeoutMs ?? 30 * 60_000;
    const pollMs = opts.pollMs ?? 5_000;
    const [details, existing] = await Promise.all([this.details(), this.listBackups()]);
    if (details.backupLimit !== undefined && existing.length >= details.backupLimit) {
      throw new BackupError(
        `Backup cap reached (${existing.length}/${details.backupLimit}). Delete or unlock an old backup in the panel first; ` +
          'this tool never deletes backups.',
      );
    }
    const created = unwrap<Backup>((await this.api.request('POST', `${this.base}/backups`, { body: { name } })).data);
    const deadline = Date.now() + timeoutMs;
    // The backup keeps running on the panel whatever happens to this connection, so a poll that fails with a
    // network error or a 5xx is not the end: keep polling until the deadline and report how many polls failed.
    let pollErrors = 0;
    let lastError = '';
    for (;;) {
      let b: Backup | undefined;
      try {
        b = await this.getBackup(created.uuid);
      } catch (err) {
        const transient = err instanceof PteroError && (err.network || (err.status ?? 0) >= 500);
        if (!transient) throw err;
        pollErrors++;
        lastError = err.message;
      }
      if (b?.completed_at) {
        if (!b.is_successful) throw new BackupError(`Backup "${b.name}" (${b.uuid}) failed.`);
        return pollErrors ? { ...b, pollErrors } : b;
      }
      if (Date.now() > deadline) {
        const why = b ? '' : ` The panel could not be reached for the last poll(s) (${pollErrors} failed; last: ${lastError}); check the panel: the backup may still finish.`;
        throw new BackupError(`Backup "${b?.name ?? name}" did not finish within ${Math.round(timeoutMs / 60_000)} min.${why}`);
      }
      await sleep(pollMs);
    }
  }

  // ---- console (websocket) ----

  /**
   * Open the console websocket, run `action` once authenticated, and collect console output
   * for `collectMs`. With replayLogs, Wings first replays recent console history.
   */
  /** A short-lived token and URL for the Wings console websocket. */
  async websocketCredentials(): Promise<{ token: string; socket: string }> {
    const r = await this.api.get(`${this.base}/websocket`);
    const { token, socket } = r.data?.data ?? {};
    if (!token || !socket) throw new Error('Panel did not return websocket credentials.');
    return { token, socket };
  }

  async console(opts: { collectMs: number; replayLogs?: boolean; action?: () => Promise<void> }): Promise<string[]> {
    const { token, socket } = await this.websocketCredentials();
    const lines: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(socket, { headers: { Origin: this.api.panelUrl } } as unknown as string[]);
      let timer: NodeJS.Timeout | undefined;
      const finish = (err?: Error) => {
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        if (err) reject(err); else resolve();
      };
      const guard = setTimeout(() => finish(new Error('Console websocket did not authenticate within 10s.')), 10_000);
      ws.addEventListener('open', () => ws.send(JSON.stringify({ event: 'auth', args: [token] })));
      ws.addEventListener('error', () => finish(new Error('Console websocket error.')));
      ws.addEventListener('message', (m) => {
        let msg: { event?: string; args?: unknown[] };
        try { msg = JSON.parse(String(m.data)); } catch { return; }
        if (msg.event === 'auth success') {
          clearTimeout(guard);
          if (opts.replayLogs) ws.send(JSON.stringify({ event: 'send logs', args: [null] }));
          (opts.action ? opts.action() : Promise.resolve()).then(
            () => { timer = setTimeout(() => finish(), opts.collectMs); },
            (err) => finish(err instanceof Error ? err : new Error(String(err))),
          );
        } else if (msg.event === 'console output') {
          lines.push(stripAnsi(String(msg.args?.[0] ?? '')));
        } else if (msg.event === 'jwt error' || msg.event === 'token expired') {
          finish(new Error(`Console websocket: ${msg.event}`));
        }
      });
    });
    return lines;
  }
}

export class BackupError extends Error {}

export const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
