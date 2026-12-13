// The open issues found on a real panel (2026-12-08), reproduced against the mock:
// - Wings signed download URLs work once; a cut-off transfer must not be retried on the same URL (that 404s).
// - One unreadable jar must not sink list_addons.
// - A backup status poll that hits a network error must not abandon a backup that is still running.
// - The backup cap is visible before it blocks a change (list_backups, server_status).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, setup } from './harness.ts';
import { EDITOR_CAP, mockServer } from './mock-panel.ts';
import { makeZip } from './fixtures/make-fixtures.ts';

/** A real plugin jar padded past the file-editor cap, so it can only be read through the signed Wings download. */
const bigJar = (name: string) => makeZip({
  'plugin.yml': `name: ${name}\nversion: 1.0.0\nmain: com.example.${name.toLowerCase()}.Main\n`,
  'pad.txt': 'x'.repeat(EDITOR_CAP * 3), // stored, not deflated, so the jar really is this big
});

const paper = (files: Record<string, string | Uint8Array> = {}) => mockServer('L', 'Paper', {
  '/server.jar': 'x', '/eula.txt': 'eula=true', '/versions/1.21.4/paper-1.21.4.jar': 'x',
  '/plugins/example-plugin.jar': fixture('example-plugin.jar'), ...files,
});

test('list_addons: a cut-off Wings download is retried with a fresh signed URL, not the spent one', async () => {
  const live = paper({ '/plugins/Big Plugin v2.jar': bigJar('BigPlugin') });
  live.cutDownloads = 2;
  const h = await setup({ servers: { live0001: live }, staging: false });
  try {
    const r = await h.call('list_addons');
    assert.equal(r.isError, false, r.text);
    const big = JSON.parse(r.text).plugins.find((p: { file: string }) => p.file.endsWith('Big Plugin v2.jar'));
    assert.equal(big.name, 'BigPlugin');
    assert.equal(big.error, undefined);
    assert.equal(live.cutDownloads, 0);
    // three signed URLs asked for, each used exactly once
    assert.equal(live.downloadTokens!.issued, 3);
    assert.equal(live.downloadTokens!.used.size, 3);
  } finally {
    await h.close();
  }
});

test('list_addons: a jar that cannot be read at all is reported, and the rest are still listed', async () => {
  const live = paper({ '/plugins/Broken.jar': bigJar('Broken') });
  live.cutDownloads = 99;
  const h = await setup({ servers: { live0001: live }, staging: false });
  try {
    const r = await h.call('list_addons');
    assert.equal(r.isError, false, r.text);
    const plugins = JSON.parse(r.text).plugins as { file: string; name: string; error?: string }[];
    assert.match(plugins.find((p) => p.file.endsWith('Broken.jar'))!.error!, /could not read the jar/);
    assert.ok(plugins.some((p) => p.name === 'ExamplePlugin'));
  } finally {
    await h.close();
  }
});

test('forced backup: dropped status polls are retried until the backup finishes, and the result says so', async () => {
  const live = paper();
  live.dropBackupPolls = 2;
  const h = await setup({ servers: { live0001: live }, staging: false, online: 0 });
  try {
    const r = await h.call('backup_then_restart', { confirm: true });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /completed/);
    assert.match(r.text, /2 status check\(s\) failed/);
    assert.equal(live.backups.length, 1);
    assert.deepEqual(live.power, ['restart']);
  } finally {
    await h.close();
  }
});

test('list_backups and server_status show how full the backup cap is', async () => {
  const done = (uuid: string, created: string, locked = false) => ({ uuid, name: uuid, is_successful: true, is_locked: locked, checksum: null, bytes: 2048, created_at: created, completed_at: created });
  const live = paper();
  live.backupLimit = 2;
  live.backups.push(done('older', '2026-01-01', true), done('newer', '2026-02-01'));
  const h = await setup({ servers: { live0001: live }, staging: false });
  try {
    const list = JSON.parse((await h.call('list_backups')).text);
    assert.match(list.usage, /^2 \/ 2 used \(FULL/);
    assert.deepEqual(list.backups.map((b: { name: string }) => b.name), ['newer', 'older']);
    assert.equal(list.backups[1].locked, true);
    assert.equal(list.backups[0].status, 'ok');
    const status = JSON.parse((await h.call('server_status')).text);
    assert.match(status.backups, /^2 \/ 2 used \(FULL/);
    live.backups.pop();
    assert.equal(JSON.parse((await h.call('server_status')).text).backups, '1 / 2 used');
    assert.equal(h.audit().length, 0); // read-only: nothing audited as a change
  } finally {
    await h.close();
  }
});
