// Long-lived console connection for the dashboard: keeps one Wings websocket open, refreshes its token,
// reconnects with backoff, keeps the last lines in memory and fans events out to subscribers.
// Read-only: commands are sent through Panel.sendCommand() by the dashboard, never through this socket.

import { stripAnsi, type Panel } from './panel.ts';

export type ConsoleEvent =
  | { type: 'reset' } // history is about to be replayed: clear the view
  | { type: 'line'; line: string }
  | { type: 'state'; state: string } // running, starting, stopping, offline
  | { type: 'stats'; stats: { cpu: number; memoryBytes: number; memoryLimitBytes: number; diskBytes: number; uptimeMs: number; state: string } }
  | { type: 'link'; status: 'connecting' | 'connected' | 'disconnected'; detail?: string };

/** The parts of a WebSocket this class uses (so tests can pass a fake). */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(event: 'open' | 'message' | 'close' | 'error', fn: (e: any) => void): void;
}
export type OpenSocket = (url: string, origin: string) => SocketLike;

const defaultOpen: OpenSocket = (url, origin) => new WebSocket(url, { headers: { Origin: origin } } as unknown as string[]) as unknown as SocketLike;

export class ConsoleStream {
  private readonly panel: Panel;
  private readonly redact: (s: string) => string;
  private readonly open: OpenSocket;
  private readonly maxLines: number;
  private readonly lines: string[] = [];
  private readonly listeners = new Set<(e: ConsoleEvent) => void>();
  private ws?: SocketLike;
  private stopped = false;
  private retryMs = 1000;
  private retryTimer?: NodeJS.Timeout;
  link: 'connecting' | 'connected' | 'disconnected' = 'disconnected';
  state = 'unknown';
  lastStats?: Extract<ConsoleEvent, { type: 'stats' }>['stats'];

  constructor(panel: Panel, opts: { redact: (s: string) => string; open?: OpenSocket; maxLines?: number }) {
    this.panel = panel;
    this.redact = opts.redact;
    this.open = opts.open ?? defaultOpen;
    this.maxLines = opts.maxLines ?? 1000;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = undefined;
  }

  history(): string[] {
    return [...this.lines];
  }

  subscribe(fn: (e: ConsoleEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(e: ConsoleEvent): void {
    for (const fn of this.listeners) {
      try { fn(e); } catch { /* a broken subscriber must not stop the others */ }
    }
  }

  private setLink(status: ConsoleStream['link'], detail?: string): void {
    this.link = status;
    this.emit({ type: 'link', status, ...(detail ? { detail: this.redact(detail) } : {}) });
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.setLink('connecting');
    let creds: { token: string; socket: string };
    try {
      creds = await this.panel.websocketCredentials();
    } catch (err) {
      return this.retry(err instanceof Error ? err.message : String(err));
    }
    if (this.stopped) return;
    let ws: SocketLike;
    try {
      ws = this.open(creds.socket, this.panel.api.panelUrl);
    } catch (err) {
      return this.retry(err instanceof Error ? err.message : String(err));
    }
    this.ws = ws;
    let closed = false;
    const onGone = (why: string) => {
      if (closed) return;
      closed = true;
      if (this.ws === ws) this.ws = undefined;
      this.retry(why);
    };
    ws.addEventListener('open', () => ws.send(JSON.stringify({ event: 'auth', args: [creds.token] })));
    ws.addEventListener('error', () => onGone('console websocket error'));
    ws.addEventListener('close', () => onGone('console websocket closed'));
    ws.addEventListener('message', (m) => {
      let msg: { event?: string; args?: unknown[] };
      try { msg = JSON.parse(String(m.data)); } catch { return; }
      switch (msg.event) {
        case 'auth success':
          this.retryMs = 1000;
          this.lines.length = 0;
          this.emit({ type: 'reset' });
          this.setLink('connected');
          ws.send(JSON.stringify({ event: 'send logs', args: [null] }));
          ws.send(JSON.stringify({ event: 'send stats', args: [null] }));
          break;
        case 'console output':
        case 'install output':
        case 'daemon message':
          for (const raw of String(msg.args?.[0] ?? '').split(/\r?\n/)) this.pushLine(raw);
          break;
        case 'status':
          this.state = String(msg.args?.[0] ?? 'unknown');
          this.emit({ type: 'state', state: this.state });
          break;
        case 'stats': {
          try {
            const s = JSON.parse(String(msg.args?.[0] ?? '{}'));
            this.state = String(s.state ?? this.state);
            this.lastStats = {
              cpu: Number(s.cpu_absolute ?? 0), memoryBytes: Number(s.memory_bytes ?? 0), memoryLimitBytes: Number(s.memory_limit_bytes ?? 0),
              diskBytes: Number(s.disk_bytes ?? 0), uptimeMs: Number(s.uptime ?? 0), state: this.state,
            };
            this.emit({ type: 'stats', stats: this.lastStats });
          } catch { /* ignore malformed stats */ }
          break;
        }
        case 'token expiring':
          // Fetch a fresh token and re-authenticate on the same socket.
          this.panel.websocketCredentials().then(
            (c) => { try { ws.send(JSON.stringify({ event: 'auth', args: [c.token] })); } catch { /* socket gone */ } },
            () => { /* the socket will expire and reconnect */ },
          );
          break;
        case 'token expired':
        case 'jwt error':
          try { ws.close(); } catch { /* ignore */ }
          onGone(`console websocket: ${msg.event}`);
          break;
      }
    });
  }

  private pushLine(raw: string): void {
    // Drop control characters and the console prompt redraws (">....", "\x1b=") that prefix lines.
    const line = this.redact(stripAnsi(raw)).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/^[>.=]+/, '');
    if (line.trim() === '') return;
    this.lines.push(line);
    if (this.lines.length > this.maxLines) this.lines.splice(0, this.lines.length - this.maxLines);
    this.emit({ type: 'line', line });
  }

  private retry(why: string): void {
    if (this.stopped) return;
    this.setLink('disconnected', why);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.connect(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
  }
}
