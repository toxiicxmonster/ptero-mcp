// Shared checklist and notes: goals, tasks and decisions that must survive between Claude sessions.
//
// One JSON file on this PC, next to the settings file (notes.json), or $PTERO_MCP_NOTES. Both the MCP server
// (Claude, through the notes_* tools) and the dashboard (the owner, Notes tab) read and change it, often at the
// same time from two processes, so every change is: take a lock file, re-read, change, write a temp file, rename.
//
// Nothing here touches the Minecraft server, so READ_ONLY, the write cap and forced backups do not apply.
// Claude can archive an item but never delete it: archived items stay in the file and can be restored.
// Only the owner (dashboard) can delete for good.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { settingsPath } from './settings.ts';

export const NOTE_KINDS = ['task', 'note'] as const;
export const PRIORITIES = ['high', 'normal', 'low'] as const;
export const AUTHORS = ['owner', 'claude'] as const;
export type Author = (typeof AUTHORS)[number];

export const ItemSchema = z.object({
  id: z.string(),
  kind: z.enum(NOTE_KINDS),
  text: z.string(),
  details: z.string().optional(),
  section: z.string().optional(),
  priority: z.enum(PRIORITIES).default('normal'),
  done: z.boolean().default(false),
  archived: z.boolean().default(false),
  created: z.string(),
  createdBy: z.enum(AUTHORS),
  updated: z.string(),
  updatedBy: z.enum(AUTHORS),
  doneAt: z.string().optional(),
});
export type NoteItem = z.infer<typeof ItemSchema>;

const FileSchema = z.object({ version: z.literal(1), items: z.array(ItemSchema) });

export const LIMITS = { text: 300, details: 4000, section: 60, items: 2000 };

export interface AddInput {
  kind?: (typeof NOTE_KINDS)[number];
  text: string;
  details?: string;
  section?: string;
  priority?: (typeof PRIORITIES)[number];
}

export interface UpdateInput {
  text?: string;
  details?: string | null; // null clears
  section?: string | null;
  priority?: (typeof PRIORITIES)[number];
  done?: boolean;
  archived?: boolean;
  kind?: (typeof NOTE_KINDS)[number];
}

export interface ListFilter {
  status?: 'open' | 'done' | 'all' | 'archived';
  section?: string;
  query?: string;
}

export function notesPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PTERO_MCP_NOTES?.trim()) return env.PTERO_MCP_NOTES.trim();
  return join(dirname(settingsPath(env)), 'notes.json');
}

export class NotesError extends Error {}

export class Notes {
  readonly path: string;
  private readonly now: () => Date;

  constructor(path = notesPath(), now: () => Date = () => new Date()) {
    this.path = path;
    this.now = now;
  }

  /** All items, in display order: open first (high priority first), then done, each oldest first. */
  read(): NoteItem[] {
    if (!existsSync(this.path)) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch {
      throw new NotesError(`Notes file ${this.path} is not valid JSON. Fix or move it; it was not overwritten.`);
    }
    const parsed = FileSchema.safeParse(raw);
    if (!parsed.success) throw new NotesError(`Notes file ${this.path} is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    return parsed.data.items;
  }

  list(filter: ListFilter = {}): NoteItem[] {
    const status = filter.status ?? 'open';
    const q = filter.query?.trim().toLowerCase();
    const section = filter.section?.trim().toLowerCase();
    return sortItems(this.read().filter((i) => {
      if (status === 'archived' ? !i.archived : i.archived) return false;
      if (status === 'open' && i.done) return false;
      if (status === 'done' && !i.done) return false;
      if (section && (i.section ?? '').toLowerCase() !== section) return false;
      if (q && !`${i.text}\n${i.details ?? ''}\n${i.section ?? ''}`.toLowerCase().includes(q)) return false;
      return true;
    }));
  }

  add(input: AddInput, by: Author): NoteItem {
    return this.change((items) => {
      if (items.length >= LIMITS.items) throw new NotesError(`The notes file holds at most ${LIMITS.items} items. Delete some archived ones from the dashboard.`);
      const at = this.now().toISOString();
      const item: NoteItem = {
        id: newId(items),
        kind: input.kind ?? 'task',
        text: clean(input.text, LIMITS.text, 'text'),
        ...(input.details?.trim() ? { details: clean(input.details, LIMITS.details, 'details', true) } : {}),
        ...(input.section?.trim() ? { section: clean(input.section, LIMITS.section, 'section') } : {}),
        priority: input.priority ?? 'normal',
        done: false,
        archived: false,
        created: at, createdBy: by, updated: at, updatedBy: by,
      };
      items.push(item);
      return item;
    });
  }

  update(id: string, patch: UpdateInput, by: Author): NoteItem {
    return this.change((items) => {
      const item = find(items, id);
      const at = this.now().toISOString();
      if (patch.text !== undefined) item.text = clean(patch.text, LIMITS.text, 'text');
      if (patch.details !== undefined) {
        if (patch.details === null || !patch.details.trim()) delete item.details;
        else item.details = clean(patch.details, LIMITS.details, 'details', true);
      }
      if (patch.section !== undefined) {
        if (patch.section === null || !patch.section.trim()) delete item.section;
        else item.section = clean(patch.section, LIMITS.section, 'section');
      }
      if (patch.priority !== undefined) item.priority = patch.priority;
      if (patch.kind !== undefined) item.kind = patch.kind;
      if (patch.done !== undefined && patch.done !== item.done) {
        item.done = patch.done;
        if (patch.done) item.doneAt = at; else delete item.doneAt;
      }
      if (patch.archived !== undefined) item.archived = patch.archived;
      item.updated = at;
      item.updatedBy = by;
      return { ...item };
    });
  }

  /** Delete for good. Owner only (the dashboard); the MCP tools archive instead. */
  remove(id: string): NoteItem {
    return this.change((items) => {
      const item = find(items, id);
      items.splice(items.indexOf(item), 1);
      return item;
    });
  }

  /** Short plain-text summary for the start of a session: open items by section, plus counts. */
  summary(): string {
    const all = this.read().filter((i) => !i.archived);
    const open = sortItems(all.filter((i) => !i.done));
    const done = all.length - open.length;
    if (!all.length) return 'The checklist is empty.';
    const lines = [`${open.length} open, ${done} done.`];
    const bySection = new Map<string, NoteItem[]>();
    for (const i of open) {
      const k = i.section ?? 'General';
      bySection.set(k, [...(bySection.get(k) ?? []), i]);
    }
    for (const [section, list] of bySection) {
      lines.push('', `## ${section}`);
      for (const i of list) lines.push(`- [${i.kind === 'note' ? 'note' : ' '}] ${i.text}${i.priority === 'high' ? ' (HIGH)' : ''}  (${i.id})`);
    }
    return lines.join('\n');
  }

  /** Lock, re-read, change, write atomically, unlock. */
  private change<T>(fn: (items: NoteItem[]) => T): T {
    mkdirSync(dirname(this.path), { recursive: true });
    const unlock = this.lock();
    try {
      const items = this.read();
      const result = fn(items);
      const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, items }, null, 2) + '\n', 'utf8');
      renameSync(tmp, this.path);
      return result;
    } finally {
      unlock();
    }
  }

  private lock(): () => void {
    const lockPath = `${this.path}.lock`;
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        closeSync(openSync(lockPath, 'wx'));
        return () => rmSync(lockPath, { force: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        // A lock older than 30 s was left by a crashed process.
        try { if (Date.now() - statSync(lockPath).mtimeMs > 30_000) rmSync(lockPath, { force: true }); } catch { /* gone already */ }
        if (Date.now() > deadline) throw new NotesError('The notes file is busy (locked by another process). Try again.');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
  }
}

const PRI = { high: 0, normal: 1, low: 2 } as const;

export function sortItems(items: NoteItem[]): NoteItem[] {
  return [...items].sort((a, b) =>
    Number(a.done) - Number(b.done) || PRI[a.priority] - PRI[b.priority] || (a.created < b.created ? -1 : a.created > b.created ? 1 : 0));
}

function find(items: NoteItem[], id: string): NoteItem {
  const item = items.find((i) => i.id === id.trim());
  if (!item) throw new NotesError(`No checklist item with id "${id}".`);
  return item;
}

/** Short ids that are easy to type: n1, n2, ... (never reused while the item exists). */
function newId(items: NoteItem[]): string {
  let max = 0;
  for (const i of items) { const m = /^n(\d+)$/.exec(i.id); if (m) max = Math.max(max, Number(m[1])); }
  return `n${max + 1}`;
}

function clean(value: string, max: number, field: string, multiline = false): string {
  let v = value.replace(/\r\n?/g, '\n').trim();
  if (!multiline) v = v.replace(/\s*\n\s*/g, ' ');
  // eslint-disable-next-line no-control-regex
  v = v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
  if (!v) throw new NotesError(`The ${field} must not be empty.`);
  if (v.length > max) throw new NotesError(`The ${field} is too long (${v.length}; at most ${max} characters).`);
  return v;
}
