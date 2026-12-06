// BACKUP_POLICY (owner setting, approved 2026-12-06): every-change (default), once-per-session, off.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, setup } from './harness.ts';
import { mockServer } from './mock-panel.ts';
import { loadConfig } from '../src/config.ts';

const paper = () => mockServer('L', 'Paper', {
  '/server.jar': 'x', '/eula.txt': 'eula=true', '/versions/1.21.4/paper-1.21.4.jar': 'x',
  '/plugins/example-plugin.jar': fixture('example-plugin.jar'),
  '/plugins/second.jar': fixture('example-plugin.jar'),
});

test('BACKUP_POLICY parses, defaults to every-change and refuses unknown values', () => {
  const base = { PTERO_URL: 'https://panel.test', PTERO_CLIENT_KEY: 'ptlc_abcdefgh', LIVE_SERVER_ID: 'aaaa1111' };
  assert.equal(loadConfig(base).backupPolicy, 'every-change');
  assert.equal(loadConfig({ ...base, BACKUP_POLICY: ' Once-Per-Session ' }).backupPolicy, 'once-per-session');
  assert.equal(loadConfig({ ...base, BACKUP_POLICY: 'off' }).backupPolicy, 'off');
  for (const bad of ['never', 'true', '0']) assert.throws(() => loadConfig({ ...base, BACKUP_POLICY: bad }), /BACKUP_POLICY must be one of/, bad);
});

test('every-change (default): each change takes its own backup', async () => {
  const live = paper();
  const h = await setup({ staging: false, servers: { live0001: live } });
  try {
    assert.equal((await h.call('remove_addon', { filename: 'example-plugin.jar', confirm: true })).isError, false);
    assert.equal((await h.call('remove_addon', { filename: 'second.jar', confirm: true })).isError, false);
    assert.equal(live.backups.length, 2);
  } finally {
    await h.close();
  }
});

test('once-per-session: only the first change takes a backup; previews say so; restart still announces', async () => {
  const live = paper();
  const h = await setup({ staging: false, servers: { live0001: live }, backupPolicy: 'once-per-session', online: 2 });
  try {
    assert.match((await h.call('remove_addon', { filename: 'example-plugin.jar' })).text, /after a successful full backup/);
    const first = await h.call('remove_addon', { filename: 'example-plugin.jar', confirm: true });
    assert.match(first.text, /Backup "ptero-mcp before remove/);
    const preview = await h.call('remove_addon', { filename: 'second.jar' });
    assert.doesNotMatch(preview.text, /backup/i);
    const second = await h.call('remove_addon', { filename: 'second.jar', confirm: true });
    assert.equal(second.isError, false, second.text);
    assert.match(second.text, /Backup skipped: this session already took/);
    assert.match((await h.call('backup_then_restart')).text, /skip the backup/);
    const r = await h.call('backup_then_restart', { confirm: true });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Announced to 2 player/);
    assert.equal(live.backups.length, 1);
    assert.deepEqual(live.power, ['restart']);
  } finally {
    await h.close();
  }
});

test('once-per-session: a failed first backup changes nothing and the next change tries again', async () => {
  const live = paper();
  live.failNextBackup = true;
  const h = await setup({ staging: false, servers: { live0001: live }, backupPolicy: 'once-per-session' });
  try {
    assert.equal((await h.call('remove_addon', { filename: 'example-plugin.jar', confirm: true })).isError, true);
    assert.ok(live.files.has('/plugins/example-plugin.jar'));
    const ok = await h.call('remove_addon', { filename: 'example-plugin.jar', confirm: true });
    assert.match(ok.text, /Backup "ptero-mcp before remove/);
  } finally {
    await h.close();
  }
});

test('off: no backups are taken, and tool descriptions say so', async () => {
  const live = paper();
  const h = await setup({ staging: false, servers: { live0001: live }, backupPolicy: 'off', online: 0 });
  try {
    const tools = (await h.client.listTools()).tools;
    assert.match(tools.find((t) => t.name === 'remove_addon')!.description!, /forced backups off/);
    const r = await h.call('remove_addon', { filename: 'example-plugin.jar', confirm: true });
    assert.match(r.text, /Backup skipped: the owner turned forced backups off/);
    assert.equal((await h.call('backup_then_restart', { confirm: true })).isError, false);
    assert.equal(live.backups.length, 0);
    assert.deepEqual(live.power, ['restart']);
  } finally {
    await h.close();
  }
});

test('BACKUP_ROTATE: a full cap deletes the oldest unlocked backup first; locked ones are kept; off by default', async () => {
  const old = (uuid: string, created: string, locked = false) => ({ uuid, name: uuid, is_successful: true, is_locked: locked, checksum: null, bytes: 1, created_at: created, completed_at: created });
  const live = paper();
  live.backupLimit = 3;
  live.backups.push(old('locked-oldest', '2026-01-01', true), old('older', '2026-02-01'), old('newer', '2026-03-01'));
  const h = await setup({ staging: false, servers: { live0001: live } });
  try {
    const r = await h.call('remove_addon', { filename: 'example-plugin.jar', confirm: true });
    assert.equal(r.isError, true, 'without BACKUP_ROTATE a full cap refuses');
    assert.match(r.text, /Backup cap reached/);
  } finally {
    await h.close();
  }
  const h2 = await setup({ staging: false, servers: { live0001: live }, rotate: true });
  try {
    const r = await h2.call('remove_addon', { filename: 'example-plugin.jar', confirm: true });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /deleted the oldest unlocked backup "older"/);
    assert.deepEqual(live.backups.map((b) => b.uuid).slice(0, 2), ['locked-oldest', 'newer']);
    assert.equal(live.backups.length, 3);
  } finally {
    await h2.close();
  }
});
