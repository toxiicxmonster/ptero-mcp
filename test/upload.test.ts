// upload_plugin: owner-supplied jars from LOCAL_UPLOAD_DIR, hash-checked, following the addon install rules.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture, setup } from './harness.ts';
import { mockServer } from './mock-panel.ts';
import { makeZip } from './fixtures/make-fixtures.ts';

const paper = (name: string) => mockServer(name, 'Paper', {
  '/server.jar': 'x', '/eula.txt': 'eula=true', '/versions/1.21.4/paper-1.21.4.jar': 'x',
  '/plugins/example-plugin.jar': fixture('example-plugin.jar'),
});
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const pluginJar = (version: string) => makeZip({ 'plugin.yml': `name: ExamplePlugin\nversion: ${version}\nmain: com.example.exampleplugin.ExamplePlugin\n` });

function uploadDir(files: Record<string, Uint8Array>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ptero-mcp-upload-'));
  for (const [n, b] of Object.entries(files)) writeFileSync(join(dir, n), b);
  return dir;
}

test('upload_plugin is not registered without LOCAL_UPLOAD_DIR', async () => {
  const h = await setup({ servers: { live0001: paper('L'), stag0001: paper('S') } });
  try {
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes('upload_plugin'));
  } finally {
    await h.close();
  }
});

test('upload_plugin: uploads to staging, moves the old jar to disabled/, refuses bad hash, paths and non-plugins', async () => {
  const jar = pluginJar('2.0.0');
  const fabric = fixture('example-fabric-mod.jar');
  const dir = uploadDir({ 'ExamplePlugin-2.0.0.jar': jar, 'fabric.jar': fabric });
  const staging = paper('S');
  const h = await setup({ servers: { live0001: paper('L'), stag0001: staging }, uploadDir: dir });
  try {
    const wrongHash = await h.call('upload_plugin', { file: 'ExamplePlugin-2.0.0.jar', sha256: 'a'.repeat(64) });
    assert.equal(wrongHash.isError, true);
    assert.match(wrongHash.text, /does not match/);

    for (const bad of ['../ExamplePlugin-2.0.0.jar', 'sub/x.jar', 'C:\\x.jar', 'notes.txt']) {
      const r = await h.call('upload_plugin', { file: bad, sha256: sha(jar) });
      assert.equal(r.isError, true, bad);
      assert.match(r.text, /plain \.jar file name/);
    }
    const missing = await h.call('upload_plugin', { file: 'Missing.jar', sha256: sha(jar) });
    assert.match(missing.text, /not found/);
    const mod = await h.call('upload_plugin', { file: 'fabric.jar', sha256: sha(fabric) });
    assert.match(mod.text, /not a Paper\/Bukkit plugin/);
    const live = await h.call('upload_plugin', { file: 'ExamplePlugin-2.0.0.jar', sha256: sha(jar), server: 'live' });
    assert.match(live.text, /STAGING only/);
    assert.ok(!staging.files.has('/plugins/ExamplePlugin-2.0.0.jar'));

    const ok = await h.call('upload_plugin', { file: 'ExamplePlugin-2.0.0.jar', sha256: sha(jar).toUpperCase() });
    assert.equal(ok.isError, false, ok.text);
    assert.match(ok.text, /OWNER-SUPPLIED/);
    assert.match(ok.text, /Replaces \(moved to plugins\/disabled\/\): plugins\/example-plugin\.jar/);
    assert.ok(staging.files.has('/plugins/ExamplePlugin-2.0.0.jar'));
    assert.ok(staging.files.has('/plugins/disabled/example-plugin.jar'));
    const outcomes = h.audit().filter((e) => e.tool === 'upload_plugin').map((e) => e.outcome);
    assert.ok(outcomes.includes('refused') && outcomes.includes('completed'));
  } finally {
    await h.close();
  }
});

test('upload_plugin on live (no staging): preview first, then a backup before the upload', async () => {
  const jar = pluginJar('2.0.0');
  const live = paper('L');
  const h = await setup({ servers: { live0001: live }, staging: false, uploadDir: uploadDir({ 'ExamplePlugin-2.0.0.jar': jar }) });
  try {
    const args = { file: 'ExamplePlugin-2.0.0.jar', sha256: sha(jar), server: 'live' };
    const preview = await h.call('upload_plugin', args);
    assert.match(preview.text, /PREVIEW ONLY/);
    assert.ok(!live.files.has('/plugins/ExamplePlugin-2.0.0.jar'));
    assert.equal(live.backups.length, 0);

    const done = await h.call('upload_plugin', { ...args, confirm: true });
    assert.equal(done.isError, false, done.text);
    assert.equal(live.backups.length, 1);
    assert.ok(live.files.has('/plugins/ExamplePlugin-2.0.0.jar'));
  } finally {
    await h.close();
  }
});
