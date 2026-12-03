// Small helpers shared by the tools.

/** Run fn over items with at most `limit` in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Hide player IPv4 addresses in log text. */
export const maskIps = (s: string) => s.replace(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g, 'x.x.x.x');

/** Compact line diff (LCS based), at most `maxLines` output lines. */
export function lineDiff(a: string, b: string, maxLines = 40): string[] {
  const A = a.split(/\r?\n/);
  const B = b.split(/\r?\n/);
  // Trim common prefix/suffix to keep the LCS table small.
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a2 = A.slice(pre, A.length - suf);
  const b2 = B.slice(pre, B.length - suf);
  if (a2.length * b2.length > 4_000_000) return [`(files differ in ${Math.max(a2.length, b2.length)} lines; too large to diff)`];
  const dp: Uint32Array[] = Array.from({ length: a2.length + 1 }, () => new Uint32Array(b2.length + 1));
  for (let i = a2.length - 1; i >= 0; i--) for (let j = b2.length - 1; j >= 0; j--) dp[i]![j] = a2[i] === b2[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while ((i < a2.length || j < b2.length) && out.length < maxLines) {
    if (i < a2.length && j < b2.length && a2[i] === b2[j]) { i++; j++; continue; }
    if (i < a2.length && (j >= b2.length || dp[i + 1]![j]! >= dp[i]![j + 1]!)) out.push(`-${pre + i + 1}: ${a2[i++]}`);
    else out.push(`+${pre + j + 1}: ${b2[j++]}`);
  }
  if (i < a2.length || j < b2.length) out.push('… (diff truncated)');
  return out;
}

export const formatBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`);

export const formatDuration = (ms: number) => {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
};
