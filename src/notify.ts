// Discord webhook notifications for update checks. The webhook URL is a secret: never echo it.

import { GuardError } from './guards.ts';
import type { UpdateEntry } from './updates.ts';

const DISCORD_HOSTS = new Set(['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']);

export function validateWebhook(url: string, allowHosts: string[] = []): URL {
  let u: URL;
  try { u = new URL(url); } catch { throw new GuardError('Discord webhook is not a valid URL.'); }
  const isDiscord = u.protocol === 'https:' && DISCORD_HOSTS.has(u.hostname) && u.pathname.startsWith('/api/webhooks/');
  if (!isDiscord && !allowHosts.includes(u.host)) throw new GuardError('Discord webhook must be https://discord.com/api/webhooks/...');
  return u;
}

export function updateSummary(serverName: string, entries: UpdateEntry[]): string {
  const auto = entries.filter((e) => e.update === 'auto');
  const manual = entries.filter((e) => e.update === 'manual');
  const lines = [`**Minecraft updates on ${serverName}:** ${auto.length} auto-updatable, ${manual.length} need a manual update`];
  for (const e of manual) {
    const tag = e.paid === true ? ' 💰 PAID' : e.paid === 'maybe' ? ' (SpigotMC, may be premium)' : '';
    lines.push(`• **${e.name}**${tag}${e.installed ? ` (installed ${e.installed})` : ''}${e.url ? ` <${e.url}>` : ''}`);
  }
  for (const e of auto) lines.push(`• ${e.name}${e.installed ? ` ${e.installed}` : ''} → auto via ${e.source}`);
  let text = lines.join('\n');
  if (text.length > 1900) text = text.slice(0, 1900) + '\n…';
  return text;
}

export async function sendDiscord(webhook: string, content: string, opts: { allowHosts?: string[] } = {}): Promise<void> {
  const u = validateWebhook(webhook, opts.allowHosts);
  const res = await fetch(u, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, username: 'ptero-mcp', allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Discord webhook returned HTTP ${res.status}`);
}
