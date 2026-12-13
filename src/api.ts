// Thin wrapper around fetch for the Pterodactyl Client API.
// - timeouts on every request
// - retry with backoff on 429 (any method) and on 5xx / network errors (GET only, so writes never repeat)
// - the API key, bearer tokens and signed-URL tokens are redacted from every log line and error

export class PteroError extends Error {
  readonly status: number | undefined;
  /** True when no HTTP answer came back at all (network error or timeout). */
  readonly network: boolean;
  constructor(message: string, status?: number, network = false) {
    super(message);
    this.status = status;
    this.network = network;
  }
}

export type BodyKind = 'json' | 'text' | 'bytes';

export interface ApiResponse<T = any> {
  status: number;
  ok: boolean;
  headers: Headers;
  data: T;
  ms: number;
}

export interface RequestOptions {
  query?: Record<string, string>;
  body?: unknown; // objects are sent as JSON; strings/bytes are sent raw
  as?: BodyKind; // how to read the response (default json)
  throwOnError?: boolean; // default true
  retries?: number; // override the client's retry count for this request (0 = never retry)
  timeoutMs?: number; // override the timeout for this request (covers reading the body too)
}

export interface ClientOptions {
  panelUrl: string;
  clientKey: string;
  timeoutMs?: number;
  retries?: number;
  baseDelayMs?: number;
  log?: (line: string) => void; // defaults to stderr (stdout belongs to the MCP transport)
  secrets?: string[]; // other values to redact everywhere (e.g. the Discord webhook URL)
}

export function makeRedactor(secrets: string[]): (text: string) => string {
  const literal = secrets.filter((s) => s.length >= 6);
  return (text: string) => {
    let out = text;
    for (const s of literal) out = out.split(s).join('[REDACTED]');
    return out
      .replace(/ptl[ac]_[A-Za-z0-9]+/g, 'ptl?_[REDACTED]')
      .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/([?&](?:token|signature|expires)=)[^&\s"']+/gi, '$1[REDACTED]')
      .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[JWT REDACTED]');
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class PteroClient {
  readonly panelUrl: string;
  readonly redact: (text: string) => string;
  private readonly key: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly baseDelayMs: number;
  private readonly log: (line: string) => void;

  constructor(opts: ClientOptions) {
    this.panelUrl = opts.panelUrl.replace(/\/+$/, '');
    this.key = opts.clientKey;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.retries = opts.retries ?? 3;
    this.baseDelayMs = opts.baseDelayMs ?? 500;
    this.redact = makeRedactor([opts.clientKey, ...(opts.secrets ?? []).filter(Boolean)]);
    const sink = opts.log ?? ((l: string) => process.stderr.write(l + '\n'));
    this.log = (l) => sink(this.redact(l));
  }

  /** Call /api/client{path} on the panel. */
  request<T = any>(method: string, path: string, opts: RequestOptions = {}): Promise<ApiResponse<T>> {
    const url = new URL(this.panelUrl + '/api/client' + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    return this.send<T>(method, url, true, opts);
  }

  get<T = any>(path: string, query?: Record<string, string>, as: BodyKind = 'json') {
    return this.request<T>('GET', path, { query, as });
  }

  /**
   * Fetch a signed URL handed out by the panel (Wings file download/upload).
   * No API key is sent; only the panel or its Wings nodes should ever be passed here.
   */
  signed<T = any>(method: string, url: string, opts: RequestOptions = {}): Promise<ApiResponse<T>> {
    return this.send<T>(method, new URL(url), false, opts);
  }

  private async send<T>(method: string, url: URL, withAuth: boolean, opts: RequestOptions): Promise<ApiResponse<T>> {
    const idempotent = method === 'GET' || method === 'HEAD';
    const label = `${method} ${url.pathname}${url.search}`;
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'ptero-mcp/0.1' };
    if (withAuth) headers.Authorization = `Bearer ${this.key}`;

    let body: BodyInit | undefined;
    if (opts.body instanceof Uint8Array || typeof opts.body === 'string' || opts.body instanceof FormData) {
      body = opts.body as BodyInit;
      if (typeof opts.body === 'string') headers['Content-Type'] = 'text/plain';
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
    }

    const retries = opts.retries ?? this.retries;
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      // Signed Wings transfers (jar downloads/uploads) get a longer timeout; it covers reading the body too.
      const timeoutMs = opts.timeoutMs ?? (withAuth ? this.timeoutMs : this.timeoutMs * 6);
      let res: Response;
      let data: unknown;
      try {
        res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
        const retryable = res.status === 429 || (res.status >= 500 && idempotent);
        if (retryable && attempt < retries) {
          const retryAfter = Number(res.headers.get('retry-after'));
          const delay = retryAfter > 0 ? Math.min(retryAfter * 1000, 30_000) : this.backoff(attempt);
          await res.body?.cancel();
          this.log(`[api] ${label} -> ${res.status}; retry ${attempt + 1}/${retries} in ${delay}ms`);
          await sleep(delay);
          continue;
        }
        data = await readBody(res, res.ok ? (opts.as ?? 'json') : 'json');
      } catch (err) {
        const reason = err instanceof Error ? (err.name === 'TimeoutError' ? `timed out after ${timeoutMs}ms` : err.message) : String(err);
        if (idempotent && attempt < retries) {
          const delay = this.backoff(attempt);
          this.log(`[api] ${label} ${reason}; retry ${attempt + 1}/${retries} in ${delay}ms`);
          await sleep(delay);
          continue;
        }
        throw new PteroError(this.redact(`${label} failed: ${reason}`), undefined, true);
      }

      const ms = Date.now() - started;
      if (!res.ok && opts.throwOnError !== false) {
        throw new PteroError(this.redact(`${label} -> HTTP ${res.status}: ${errorDetail(data)}`), res.status);
      }
      return { status: res.status, ok: res.ok, headers: res.headers, data: data as T, ms };
    }
  }

  private backoff(attempt: number): number {
    return Math.round(this.baseDelayMs * 2 ** attempt * (0.75 + Math.random() * 0.5));
  }
}

async function readBody(res: Response, as: BodyKind): Promise<unknown> {
  if (as === 'bytes') return new Uint8Array(await res.arrayBuffer());
  const text = await res.text();
  if (as === 'text') return text;
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Pterodactyl errors look like { errors: [{ code, status, detail }] }. */
function errorDetail(data: unknown): string {
  const errs = (data as { errors?: { code?: string; detail?: string }[] } | null)?.errors;
  if (Array.isArray(errs) && errs.length > 0) return errs.map((e) => `${e.code ?? 'error'}: ${e.detail ?? ''}`).join('; ');
  const s = typeof data === 'string' ? data : JSON.stringify(data);
  return (s ?? '').slice(0, 300);
}
