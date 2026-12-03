// Turn server logs and crash reports into a short list of problems with the addon to blame.
// Returns key stack frames, never whole logs.

import type { AddonInfo } from './addons.ts';

export interface Problem {
  kind: 'enable-failed' | 'load-failed' | 'exception' | 'crash-report';
  suspect?: string; // plugin or mod held responsible
  message: string;
  frames: string[];
  count: number;
  firstLine?: number;
}

const MAX_FRAMES = 6;
const EXCEPTION_LINE = /((?:[a-zA-Z_$][\w$]*\.)+[A-Z][\w$]*(?:Exception|Error|Throwable))(?::\s?(.*))?$/;
const FRAME = /^\s+at\s+(\S+)/;

/** Scan a log for plugin/mod failures and exceptions. `addons` lets stack frames be attributed by package. */
export function analyzeLog(text: string, addons: AddonInfo[] = []): Problem[] {
  const lines = text.split(/\r?\n/);
  const problems = new Map<string, Problem>();
  const add = (p: Omit<Problem, 'count'>) => {
    const key = `${p.kind}|${p.suspect}|${p.message}|${p.frames[0] ?? ''}`;
    const existing = problems.get(key);
    if (existing) existing.count++;
    else problems.set(key, { ...p, count: 1 });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    let m = /Error occurred while enabling (\S+)(?: v(\S+))?/.exec(line);
    if (m) {
      const st = collectTrace(lines, i + 1);
      add({ kind: 'enable-failed', suspect: m[1], message: `${m[1]} failed to enable${m[2] ? ` (v${m[2]})` : ''}: ${st.message ?? 'see frames'}`, frames: st.frames, firstLine: i + 1 });
      i = st.end;
      continue;
    }
    m = /Could not load '([^']+)'(?: in folder '[^']*')?/.exec(line);
    if (m) {
      const st = collectTrace(lines, i + 1);
      const file = m[1]!.replace(/^.*[\\/]/, '');
      add({ kind: 'load-failed', suspect: file, message: `Could not load ${file}: ${st.message ?? line.slice(m.index + m[0].length).trim()}`, frames: st.frames, firstLine: i + 1 });
      i = st.end;
      continue;
    }
    // Mod loaders: "Failed to load mod X", "Mod X has failed to load correctly", "Mod resolution failed"
    m = /(?:Failed to (?:load|create) mod(?: instance)?:?\s*(?:ModID:\s*)?|Mod (?:\S+ )?\(?)([a-z0-9_-]+)\)? has failed to load/i.exec(line);
    if (m) {
      const st = collectTrace(lines, i + 1);
      add({ kind: 'load-failed', suspect: m[1], message: line.replace(/^.*?\]:\s*/, '').slice(0, 300), frames: st.frames, firstLine: i + 1 });
      i = st.end;
      continue;
    }

    const ex = EXCEPTION_LINE.exec(line);
    if (ex && FRAME.test(lines[i + 1] ?? '')) {
      const st = collectTrace(lines, i);
      const bracket = /\[([A-Za-z0-9_ -]{2,40})\]\s/.exec((lines[i - 1] ?? '') + ' ' + line.replace(/^\[[^\]]*\]\s*\[[^\]]*\]:?/, ''));
      const suspect = attribute(st.allFrames, addons) ?? (bracket && !/thread|main|INFO|WARN|ERROR|Server/i.test(bracket[1]!) ? bracket[1] : undefined);
      add({ kind: 'exception', suspect, message: `${ex[1]}${ex[2] ? `: ${ex[2].slice(0, 200)}` : ''}`, frames: st.frames, firstLine: i + 1 });
      i = st.end;
    }
  }
  return [...problems.values()];
}

/** Read an exception + its "at" frames and "Caused by" chain, starting at line `start`. */
function collectTrace(lines: string[], start: number) {
  let message: string | undefined;
  const frames: string[] = [];
  const allFrames: string[] = [];
  let i = start;
  for (; i < lines.length && i < start + 400; i++) {
    const l = lines[i]!;
    const f = FRAME.exec(l);
    if (f) {
      allFrames.push(f[1]!);
      if (frames.length < MAX_FRAMES && !isBoringFrame(f[1]!)) frames.push(`at ${f[1]}`);
      continue;
    }
    if (/^\s*Caused by:/.test(l)) { message = l.trim().slice(0, 300); frames.push(l.trim().slice(0, 200)); continue; }
    if (/^\s+\.\.\. \d+ more/.test(l)) continue;
    if (i === start && EXCEPTION_LINE.test(l)) { message = EXCEPTION_LINE.exec(l)![0].slice(0, 300); continue; }
    break;
  }
  return { message, frames, allFrames, end: Math.max(start, i - 1) };
}

const isBoringFrame = (f: string) => /^(java\.|javax\.|jdk\.|sun\.|com\.mojang\.|net\.minecraft\.|io\.netty\.|org\.bukkit\.craftbukkit\.|cpw\.mods\.|net\.neoforged\.fml\.|net\.minecraftforge\.fml\.|net\.fabricmc\.loader\.)/.test(f);

/** Name the addon whose package appears first in the stack. */
export function attribute(frames: string[], addons: AddonInfo[]): string | undefined {
  for (const f of frames) {
    for (const a of addons) {
      if (a.packages?.some((p) => p && f.startsWith(p + '.'))) return a.name;
    }
  }
  return undefined;
}

/** Summarize a Minecraft crash report: description, first exception, key frames, and suspected mods. */
export function analyzeCrashReport(text: string, addons: AddonInfo[] = []): Problem {
  const lines = text.split(/\r?\n/);
  const description = /^Description:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? 'unknown';
  const exIdx = lines.findIndex((l, i) => EXCEPTION_LINE.test(l) && FRAME.test(lines[i + 1] ?? ''));
  const st = exIdx >= 0 ? collectTrace(lines, exIdx) : { message: undefined, frames: [], allFrames: [] };
  const suspects: string[] = [];
  const sIdx = lines.findIndex((l) => /^\s*Suspected Mods?:/i.test(l));
  if (sIdx >= 0) {
    const inline = lines[sIdx]!.replace(/^\s*Suspected Mods?:\s*/i, '').trim();
    if (inline && !/^none$/i.test(inline)) suspects.push(inline);
    for (let i = sIdx + 1; i < lines.length && /^\s+\S/.test(lines[i]!); i++) suspects.push(lines[i]!.trim());
  }
  const byPackage = attribute(st.allFrames, addons);
  const suspect = suspects.length ? suspects.join('; ') : byPackage;
  return {
    kind: 'crash-report',
    suspect,
    message: `${description}${st.message ? ` | ${st.message}` : ''}`.slice(0, 400),
    frames: st.frames,
    count: 1,
  };
}
