// Version ordering for updates (never downgrade) and EssentialsX dev-build entries.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddonInfo } from '../src/addons.ts';
import { compareVersions, essentialsDevEntries, isPrerelease, type UpdateEntry } from '../src/updates.ts';

test('compareVersions: a stable release older than the installed snapshot is older', () => {
  assert.ok(compareVersions('5.12.3', '5.12.4-SNAPSHOT') < 0);
  assert.ok(compareVersions('3.8.0', '3.9.0-SNAPSHOT-558') < 0);
});

test('compareVersions: newer builds and releases of the same version are newer', () => {
  assert.ok(compareVersions('3.9.0-SNAPSHOT-559', '3.9.0-SNAPSHOT-558') > 0);
  assert.ok(compareVersions('5.12.4-SNAPSHOT+1147', '5.12.4-SNAPSHOT') > 0);
  assert.ok(compareVersions('2.22.1-dev+29-f25c56a', '2.22.1-dev+28-f8724e2') > 0);
  assert.ok(compareVersions('3.9.0', '3.9.0-SNAPSHOT-559') > 0);
  assert.ok(compareVersions('v5.5.95-bukkit', '5.5.71') > 0);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('abc', '1.0'), 0);
});

test('isPrerelease', () => {
  for (const v of ['5.12.4-SNAPSHOT', '2.22.1-dev+28-f8724e2', '1.0-beta.2', '2.0.0-alpha', '1.1-rc1']) assert.ok(isPrerelease(v), v);
  for (const v of ['5.5.95', '2.3.75', '7.1.1']) assert.ok(!isPrerelease(v), v);
});

const addon = (name: string, version: string): AddonInfo => ({ file: `plugins/${name}-${version}.jar`, kind: 'bukkit-plugin', id: name.toLowerCase(), name, version });

test('essentialsDevEntries: an out-of-date dev Essentials makes every dev module auto-updatable from the CI', () => {
  const addons = [addon('Essentials', '2.22.1-dev+28-f8724e2'), addon('EssentialsChat', '2.22.1-dev+28-f8724e2'), addon('EssentialsSpawn', '2.22.1-dev+28-f8724e2'), addon('LuckPerms', '5.5.95')];
  const entries: UpdateEntry[] = [{ name: 'Essentials', file: addons[0]!.file, installed: addons[0]!.version, message: "You're 1 EssentialsX dev build(s) out of date!", versionsMentioned: [], update: 'manual', how: 'Manual' }];
  const out = essentialsDevEntries(entries, addons);
  assert.deepEqual(out.map((e) => [e.name, e.update, e.source, e.project]), [
    ['Essentials', 'auto', 'essentialsx-ci', 'essentialsx'],
    ['EssentialsChat', 'auto', 'essentialsx-ci', 'essentialsxchat'],
    ['EssentialsSpawn', 'auto', 'essentialsx-ci', 'essentialsxspawn'],
  ]);
});

test('essentialsDevEntries: stable EssentialsX and up-to-date servers are left alone', () => {
  const stable = [addon('Essentials', '2.21.0')];
  const e: UpdateEntry[] = [{ name: 'Essentials', file: stable[0]!.file, installed: '2.21.0', message: 'new version', versionsMentioned: [], update: 'manual', how: 'Manual' }];
  assert.deepEqual(essentialsDevEntries(e, stable), e);
  assert.deepEqual(essentialsDevEntries([], [addon('Essentials', '2.22.1-dev+28-f8724e2')]), []);
});
