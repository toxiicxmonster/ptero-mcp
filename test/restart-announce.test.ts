// backup_then_restart must announce the restart when players are online (owner rule, 2026-12-05).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './harness.ts';
import { mockServer } from './mock-panel.ts';

const paper = (name: string) => mockServer(name, 'Paper', { '/server.jar': 'x', '/eula.txt': 'eula=true', '/versions/1.21.4/paper-1.21.4.jar': 'x' });
const COUNTDOWN = ['say The server is restarting in 30 seconds.', ...[10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((i) => `say Restarting in ${i}...`)];

test('backup_then_restart: players online get a 30-second warning and a 10-second countdown before the restart', async () => {
  const live = paper('L');
  const h = await setup({ servers: { live0001: live }, staging: false, online: 2 });
  try {
    const preview = await h.call('backup_then_restart', { server: 'live' });
    assert.match(preview.text, /announce the restart \(2 player\(s\) online/);
    assert.deepEqual(live.commands, []);

    const r = await h.call('backup_then_restart', { server: 'live', confirm: true });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(live.commands, COUNTDOWN);
    assert.deepEqual(live.power, ['restart']);
    assert.match(r.text, /Announced to 2 player\(s\)/);
  } finally {
    await h.close();
  }
});

test('backup_then_restart: no announcement when nobody is online', async () => {
  const live = paper('L');
  const h = await setup({ servers: { live0001: live }, staging: false, online: 0 });
  try {
    const r = await h.call('backup_then_restart', { server: 'live', confirm: true });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(live.commands, []);
    assert.deepEqual(live.power, ['restart']);
    assert.match(r.text, /No players online/);
  } finally {
    await h.close();
  }
});

test('backup_then_restart: a failed backup restarts nothing and announces nothing', async () => {
  const live = paper('L');
  live.failNextBackup = true;
  const h = await setup({ servers: { live0001: live }, staging: false, online: 5 });
  try {
    const r = await h.call('backup_then_restart', { server: 'live', confirm: true });
    assert.equal(r.isError, true);
    assert.deepEqual(live.commands, []);
    assert.deepEqual(live.power, []);
  } finally {
    await h.close();
  }
});
