// The shared checklist: one file that Claude (notes_* tools) and the owner (dashboard Notes tab) both change.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Notes } from '../src/notes.ts';
import { setup } from './harness.ts';
import { mockServer } from './mock-panel.ts';

const tmpNotes = () => new Notes(join(mkdtempSync(join(tmpdir(), 'ptero-mcp-notes-')), 'notes.json'));
const paper = () => mockServer('L', 'Paper', { '/server.jar': 'x', '/eula.txt': 'eula=true', '/versions/1.21.4/paper-1.21.4.jar': 'x' });

test('store: add, update, done/reopen, archive, delete; ids are short and never reused while the item exists', () => {
  const n = tmpNotes();
  const a = n.add({ text: 'Fresh survival world', section: 'Public beta', priority: 'high' }, 'owner');
  const b = n.add({ text: 'Rad Purifier is the cure name', kind: 'note', section: 'Decisions' }, 'claude');
  assert.deepEqual([a.id, b.id], ['n1', 'n2']);
  const done = n.update('n1', { done: true }, 'claude');
  assert.equal(done.done, true);
  assert.ok(done.doneAt);
  assert.equal(done.updatedBy, 'claude');
  assert.equal(n.update('n1', { done: false }, 'owner').doneAt, undefined);
  n.update('n2', { archived: true }, 'claude');
  assert.deepEqual(n.list().map((i) => i.id), ['n1']);
  assert.deepEqual(n.list({ status: 'archived' }).map((i) => i.id), ['n2']);
  assert.equal(n.add({ text: 'third' }, 'owner').id, 'n3');
  n.remove('n2');
  assert.deepEqual(n.read().map((i) => i.id), ['n1', 'n3']);
  assert.throws(() => n.update('n99', { done: true }, 'owner'), /No checklist item/);
  assert.throws(() => n.add({ text: '   ' }, 'owner'), /must not be empty/);
  assert.throws(() => n.add({ text: 'x'.repeat(301) }, 'owner'), /too long/);
});

test('store: summary groups open items by section, high priority first; filters by section and search', () => {
  const n = tmpNotes();
  n.add({ text: 'Bedrock test', section: 'Public beta' }, 'owner');
  n.add({ text: 'Freeze plugin versions', section: 'Public beta', priority: 'high' }, 'claude');
  n.add({ text: 'Old item' }, 'owner');
  n.update('n3', { done: true }, 'owner');
  const s = n.summary();
  assert.match(s, /^2 open, 1 done\./);
  assert.ok(s.indexOf('Freeze plugin versions') < s.indexOf('Bedrock test'));
  assert.match(s, /\(HIGH\)/);
  assert.doesNotMatch(s, /Old item/);
  assert.equal(n.list({ section: 'public beta' }).length, 2);
  assert.deepEqual(n.list({ status: 'all', query: 'old' }).map((i) => i.text), ['Old item']);
});

test('store: a second writer (another process) is never overwritten: every change re-reads under the lock', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'ptero-mcp-notes-')), 'notes.json');
  const claude = new Notes(path), dashboard = new Notes(path);
  claude.add({ text: 'from claude' }, 'claude');
  dashboard.add({ text: 'from the owner' }, 'owner');
  claude.update('n2', { done: true }, 'claude');
  assert.deepEqual(new Notes(path).read().map((i) => [i.text, i.done]), [['from claude', false], ['from the owner', true]]);
  // a stale lock left by a crashed process is cleared; a corrupt file is reported, never overwritten
  writeFileSync(path, '{ not json');
  assert.throws(() => claude.add({ text: 'x' }, 'claude'), /not valid JSON/);
  assert.equal(readFileSync(path, 'utf8'), '{ not json');
});

test('notes tools: listed in READ_ONLY too, summary by default, add/update by claude, no way to delete', async () => {
  const h = await setup({ servers: { live0001: paper() }, staging: false, readOnly: true });
  try {
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    for (const t of ['notes_list', 'notes_add', 'notes_update']) assert.ok(names.includes(t), t);
    assert.ok(!names.some((t) => /notes_(remove|delete)/.test(t)));
    assert.match((await h.call('notes_list')).text, /The checklist is empty/);

    const added = JSON.parse((await h.call('notes_add', { text: 'Run a closed playtest', section: 'Public beta', priority: 'high', details: 'Covers bounties (2 players).' })).text).added;
    assert.equal(added.id, 'n1');
    assert.match(added.updated, /by claude$/);
    assert.match((await h.call('notes_list')).text, /## Public beta\n- \[ \] Run a closed playtest \(HIGH\)  \(n1\)/);

    assert.equal(JSON.parse((await h.call('notes_update', { id: 'n1', done: true })).text).updated.done, true);
    assert.equal(JSON.parse((await h.call('notes_list', { status: 'done' })).text).items[0].details, 'Covers bounties (2 players).');
    const archived = JSON.parse((await h.call('notes_update', { id: 'n1', archived: true })).text).updated;
    assert.equal(archived.archived, true);
    assert.equal(JSON.parse((await h.call('notes_list', { status: 'archived' })).text).count, 1); // archived, not gone

    const nothing = await h.call('notes_update', { id: 'n1' });
    assert.equal(nothing.isError, true);
    const missing = await h.call('notes_update', { id: 'n7', done: true });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /^No checklist item/);
    assert.equal(h.audit().length, 0); // the notes file is local: no server mutation, nothing for the audit log
  } finally {
    await h.close();
  }
});
