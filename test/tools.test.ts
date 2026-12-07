// End-to-end tool tests against the mock panel: confirm flow, guards through the tools, backups, installs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, setup } from './harness.ts';
import { mockServer, type MockServer } from './mock-panel.ts';
import { makeZip } from './fixtures/make-fixtures.ts';

const td = new TextDecoder();
const paper = (name: string, extra: Record<string, string | Uint8Array> = {}) => mockServer(name, 'Paper', {
  '/server.jar': 'x', '/eula.txt': 'eula=true', '/config/paper-global.yml': 'chunks: 8\n', '/versions/1.21.4/paper-1.21.4.jar': 'x',
  '/plugins/example-plugin.jar': fixture('example-plugin.jar'),
  '/plugins/ExamplePlugin/config.yml': 'greeting: hello\nbot-token: "s3cr3t-value"\n',
  '/logs/latest.log': '[12:00:00 INFO]: player joined from /203.0.113.7:51234\n',
  '/world/level.dat': 'x',
  ...extra,
});
const file = (s: MockServer, p: string) => (s.files.has(p) ? td.decode(s.files.get(p)) : undefined);
const pluginJar = (version: string) => makeZip({ 'plugin.yml': `name: ExamplePlugin\nversion: ${version}\nmain: com.example.exampleplugin.ExamplePlugin\n` });

test('read-only profile registers no write tools', async () => {
  const h = await setup({ readOnly: true, servers: { live0001: paper('L'), stag0001: paper('S') } });
  try {
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('read_file') && names.includes('diff_staging_vs_live'));
    for (const w of ['send_command', 'write_file', 'install_addon', 'remove_addon', 'backup_then_restart', 'promote_file']) assert.ok(!names.includes(w), w);
  } finally {
    await h.close();
  }
});

test('confirm flow: live write without confirm is only a preview, with confirm it writes', async () => {
  const live = paper('L');
  const h = await setup({ servers: { live0001: live, stag0001: paper('S') } });
  try {
    const args = { server: 'live', path: 'config/paper-global.yml', content: 'chunks: 12\n' };
    const preview = await h.call('write_file', args);
    assert.equal(preview.isError, false);
    assert.match(preview.text, /PREVIEW ONLY/);
    assert.match(preview.text, /-1: chunks: 8\n\+1: chunks: 12/);
    assert.equal(file(live, '/config/paper-global.yml'), 'chunks: 8\n'); // unchanged

    const done = await h.call('write_file', { ...args, confirm: true });
    assert.equal(done.isError, false, done.text);
    assert.equal(file(live, '/config/paper-global.yml'), 'chunks: 12\n');

    // staging needs no confirm
    const st = await h.call('write_file', { server: 'staging', path: 'plugins/ExamplePlugin/config.yml', content: 'greeting: hi\n' });
    assert.equal(st.isError, false, st.text);

    const outcomes = h.audit().filter((e) => e.tool === 'write_file').map((e) => `${e.server}:${e.outcome}`);
    assert.deepEqual(outcomes, ['live:attempted', 'live:preview', 'live:attempted', 'live:completed', 'staging:attempted', 'staging:completed']);
    assert.ok(!h.auditRaw().includes('chunks: 12'), 'file content is never logged verbatim');
  } finally {
    await h.close();
  }
});

test('write cap "unlimited": writes keep going and replies say so', async () => {
  const staging = paper('S');
  const h = await setup({ maxWrites: 'unlimited', servers: { live0001: paper('L'), stag0001: staging } });
  try {
    for (let i = 1; i <= 25; i++) {
      const r = await h.call('write_file', { path: 'bukkit.yml', content: `a: ${i}\n` });
      assert.equal(r.isError, false, r.text);
      if (i === 25) assert.match(r.text, /writes used this session: 25 \(unlimited\)/);
    }
    assert.equal(file(staging, '/bukkit.yml'), 'a: 25\n');
  } finally {
    await h.close();
  }
});

test('guards through the tools: protected paths, blocklist, redaction, write cap', async () => {
  const staging = paper('S');
  const h = await setup({ maxWrites: 2, servers: { live0001: paper('L'), stag0001: staging } });
  try {
    for (const path of ['world/level.dat', 'server.properties', '../../etc/passwd', 'plugins/example-plugin.jar']) {
      const r = await h.call('write_file', { path, content: 'x' });
      assert.equal(r.isError, true, path);
    }
    assert.equal((await h.call('read_file', { path: 'server.properties' })).isError, true);
    assert.equal((await h.call('read_file', { path: 'world/level.dat' })).isError, true);

    const cfg = await h.call('read_file', { path: 'plugins/ExamplePlugin/config.yml' });
    assert.ok(!cfg.text.includes('s3cr3t-value') && cfg.text.includes('greeting: hello'));
    const roundTrip = await h.call('write_file', { path: 'plugins/ExamplePlugin/config.yml', content: cfg.text.split('\n\n')[1]! });
    assert.equal(roundTrip.isError, true, 'writing back redacted secrets is refused');
    assert.match(file(staging, '/plugins/ExamplePlugin/config.yml')!, /s3cr3t-value/);

    assert.match((await h.call('tail_logs', { lines: 5 })).text, /x\.x\.x\.x/);

    for (const command of ['stop', 'op Steve', 'whitelist off', 'execute as @a run kill @s']) {
      const r = await h.call('send_command', { command });
      assert.equal(r.isError, true, command);
    }
    assert.deepEqual(staging.commands, []);
    const ok = await h.call('send_command', { command: 'say hello' });
    assert.equal(ok.isError, false, ok.text);
    assert.deepEqual(staging.commands, ['say hello']);

    assert.equal((await h.call('write_file', { path: 'bukkit.yml', content: 'a: 1\n' })).isError, false); // 2nd write
    const capped = await h.call('write_file', { path: 'bukkit.yml', content: 'a: 2\n' });
    assert.match(capped.text, /write cap \(2\)/);
    assert.ok(h.audit().some((e) => e.outcome === 'refused' && /write cap/.test(e.detail ?? '')));
  } finally {
    await h.close();
  }
});

test('server.properties: readable only with the owner setting, secrets redacted, never writable', async () => {
  const props = 'motd=Hello\nenable-query=true\nquery.port=25585\nrcon.password=hunter2\nmanagement-server-secret=abc123\n';
  const mk = () => paper('S', { '/server.properties': props });
  const off = await setup({ servers: { live0001: paper('L'), stag0001: mk() } });
  try {
    const r = await off.call('read_file', { path: 'server.properties' });
    assert.equal(r.isError, true);
    assert.match(r.text, /ALLOW_READ_SERVER_PROPERTIES/);
  } finally {
    await off.close();
  }
  const on = await setup({ allowServerProperties: true, servers: { live0001: paper('L'), stag0001: mk() } });
  try {
    const r = await on.call('read_file', { path: 'server.properties' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /query\.port=25585/);
    assert.ok(!r.text.includes('hunter2') && !r.text.includes('abc123'), r.text);
    for (const p of ['ops.json', 'whitelist.json', 'world/level.dat', 'plugins/x/server.properties']) assert.equal((await on.call('read_file', { path: p })).isError, true, p);
    assert.equal((await on.call('write_file', { path: 'server.properties', content: 'motd=x\n' })).isError, true);
  } finally {
    await on.close();
  }
});

test('backup_then_restart aborts when the backup fails, restarts when it succeeds, then enforces the cooldown', async () => {
  const staging = paper('S');
  const h = await setup({ servers: { live0001: paper('L'), stag0001: staging } });
  try {
    staging.failNextBackup = true;
    const failed = await h.call('backup_then_restart');
    assert.equal(failed.isError, true);
    assert.match(failed.text, /failed.*NOT restarted/s);
    assert.deepEqual(staging.power, []);
    assert.ok(h.audit().some((e) => e.tool === 'backup_then_restart' && e.outcome === 'failed'));

    const ok = await h.call('backup_then_restart');
    assert.equal(ok.isError, false, ok.text);
    assert.deepEqual(staging.power, ['restart']);

    const again = await h.call('backup_then_restart');
    assert.match(again.text, /cooldown/);
    assert.deepEqual(staging.power, ['restart']);
  } finally {
    await h.close();
  }
});

test('backup cap: refuses rather than deleting old backups', async () => {
  const staging = paper('S');
  staging.backupLimit = 1;
  staging.backups.push({ uuid: 'old', name: 'old', is_successful: true, is_locked: true, checksum: null, bytes: 1, created_at: '', completed_at: 'x' });
  const h = await setup({ servers: { live0001: paper('L'), stag0001: staging } });
  try {
    const r = await h.call('backup_then_restart');
    assert.match(r.text, /Backup cap reached \(1\/1\)/);
    assert.deepEqual(staging.power, []);
    assert.equal(staging.backups.length, 1);
  } finally {
    await h.close();
  }
});

test('install_addon: refuses platform or version mismatch, and live when staging exists', async () => {
  const staging = paper('S');
  const h = await setup({
    servers: { live0001: paper('L'), stag0001: staging },
    modrinth: {
      'fabric-only': { title: 'Fabric Only', versions: [{ version: '1.0', loaders: ['fabric'], gameVersions: ['1.21.4'], fileName: 'fabric-only-1.0.jar', bytes: fixture('example-fabric-mod.jar') }] },
      'old-plugin': { title: 'Old Plugin', versions: [{ version: '2.0', loaders: ['paper'], gameVersions: ['1.20.1'], fileName: 'old-2.0.jar', bytes: pluginJar('2.0') }] },
    },
  });
  try {
    const wrongLoader = await h.call('install_addon', { project: 'fabric-only' });
    assert.equal(wrongLoader.isError, true);
    assert.match(wrongLoader.text, /does not match this server.*paper\/spigot\/bukkit.*1\.21\.4/s);
    const wrongMc = await h.call('install_addon', { project: 'old-plugin' });
    assert.match(wrongMc.text, /does not match this server/);
    const live = await h.call('install_addon', { project: 'old-plugin', server: 'live' });
    assert.match(live.text, /STAGING only/);
    assert.ok(![...staging.files.keys()].some((f) => f.includes('fabric-only') || f.includes('old-2.0')));
  } finally {
    await h.close();
  }
});

test('install_addon: verified install replaces the old jar (moved to disabled/), bad hash is refused', async () => {
  const staging = paper('S');
  const h = await setup({
    servers: { live0001: paper('L'), stag0001: staging },
    modrinth: { exampleplugin: { title: 'ExamplePlugin', versions: [
      { version: '1.4.0-SNAPSHOT', channel: 'beta', loaders: ['paper'], gameVersions: ['1.21.4'], fileName: 'ExamplePlugin-1.4.0-SNAPSHOT.jar', bytes: pluginJar('1.4.0-SNAPSHOT') },
      { version: '1.3.0', loaders: ['paper', 'spigot'], gameVersions: ['1.21.3', '1.21.4'], fileName: 'ExamplePlugin-1.3.0.jar', bytes: pluginJar('1.3.0') },
    ] } },
    hangar: { tampered: { name: 'Tampered', versions: [{ version: '1.0', loaders: ['paper'], gameVersions: ['1.21.4'], fileName: 'Tampered.jar', bytes: pluginJar('9'), badHash: true }] } },
  });
  try {
    const r = await h.call('install_addon', { project: 'exampleplugin' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Replaces \(moved to plugins\/disabled\/\): plugins\/example-plugin\.jar \(1\.2\.3\)/);
    assert.ok(staging.files.has('/plugins/ExamplePlugin-1.3.0.jar'));
    assert.ok(staging.files.has('/plugins/disabled/example-plugin.jar'));
    assert.ok(!staging.files.has('/plugins/example-plugin.jar'));

    const bad = await h.call('install_addon', { project: 'tampered', source: 'hangar' });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /sha256 .* does not match/);
    assert.ok(!staging.files.has('/plugins/Tampered.jar'));
  } finally {
    await h.close();
  }
});

test('without staging: addon changes go to live only with confirm, after a successful backup', async () => {
  const live = paper('L');
  const h = await setup({ staging: false, servers: { live0001: live } });
  try {
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    assert.ok(!names.includes('promote_file') && !names.includes('diff_staging_vs_live'));

    const preview = await h.call('remove_addon', { filename: 'example-plugin.jar' });
    assert.match(preview.text, /PREVIEW ONLY[\s\S]*after a successful full backup/);
    assert.ok(live.files.has('/plugins/example-plugin.jar'));

    live.failNextBackup = true;
    const failed = await h.call('remove_addon', { filename: 'example-plugin.jar', confirm: true });
    assert.equal(failed.isError, true);
    assert.ok(live.files.has('/plugins/example-plugin.jar'), 'nothing changes when the backup fails');

    const done = await h.call('remove_addon', { filename: 'example-plugin.jar', confirm: true });
    assert.equal(done.isError, false, done.text);
    assert.ok(live.files.has('/plugins/disabled/example-plugin.jar'));
    assert.equal(live.backups.filter((b) => b.is_successful).length, 1);
  } finally {
    await h.close();
  }
});

test('promote_file: preview, then backup of live and copy', async () => {
  const live = paper('L');
  const staging = paper('S', { '/config/paper-global.yml': 'chunks: 16\n' });
  const h = await setup({ servers: { live0001: live, stag0001: staging } });
  try {
    const p = await h.call('promote_file', { path: 'config/paper-global.yml' });
    assert.match(p.text, /PREVIEW ONLY[\s\S]*-1: chunks: 8[\s\S]*\+1: chunks: 16/);
    assert.equal(file(live, '/config/paper-global.yml'), 'chunks: 8\n');
    const r = await h.call('promote_file', { path: 'config/paper-global.yml', confirm: true });
    assert.equal(r.isError, false, r.text);
    assert.equal(file(live, '/config/paper-global.yml'), 'chunks: 16\n');
    assert.equal(live.backups.length, 1);
    assert.equal((await h.call('promote_file', { path: 'server.properties', confirm: true })).isError, true);
  } finally {
    await h.close();
  }
});

test('diff_staging_vs_live and diagnose_errors', async () => {
  const live = paper('L');
  const staging = paper('S', {
    '/config/paper-global.yml': 'chunks: 16\n',
    '/plugins/example-plugin.jar': pluginJar('1.3.0'),
    '/logs/latest.log': '[12:00:01 ERROR]: Error occurred while enabling ExamplePlugin v1.3.0 (Is it up to date?)\njava.lang.IllegalStateException: bad config\n\tat com.example.exampleplugin.ExamplePlugin.onEnable(ExamplePlugin.java:42)\n',
  });
  const h = await setup({ servers: { live0001: live, stag0001: staging } });
  try {
    const d = JSON.parse((await h.call('diff_staging_vs_live')).text);
    assert.deepEqual(d.plugins.version_differs, ['ExamplePlugin: staging 1.3.0, live 1.2.3']);
    assert.ok(d.configs.changed['/config/paper-global.yml']);
    const diag = JSON.parse((await h.call('diagnose_errors')).text);
    assert.equal(diag.problems[0].suspect, 'ExamplePlugin');
    assert.equal(diag.problems[0].kind, 'enable-failed');
  } finally {
    await h.close();
  }
});

test('GeyserMC source: only Geyser/Floodgate, MC version checked via Hangar, hash verified', async () => {
  const staging = paper('S');
  const fg = makeZip({ 'plugin.yml': 'name: floodgate\nversion: 2.2.5\nmain: org.geysermc.floodgate.SpigotPlugin\n' });
  const hangarMeta = (v: string[]) => ({ name: 'Floodgate', versions: [{ version: 'Floodgate', loaders: ['paper'], gameVersions: v, fileName: 'x.jar', bytes: fg }] });
  const h = await setup({
    servers: { live0001: paper('L'), stag0001: staging },
    geysermc: { floodgate: { version: '2.2.5', build: 141, bytes: fg }, geyser: { version: '2.12.1', build: 1317, bytes: fg, badHash: true }, exampleplugin: { version: '9', build: 1, bytes: fg } },
    hangar: { Floodgate: hangarMeta(['1.21.3', '1.21.4']), Geyser: hangarMeta(['1.21.4']) },
  });
  try {
    const r = await h.call('install_addon', { project: 'floodgate' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /2\.2\.5-b141 from geysermc/);
    assert.ok(staging.files.has('/plugins/floodgate-spigot.jar'));

    const bad = await h.call('install_addon', { project: 'geyser' });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /sha256 .* does not match/);

    // Any other project never comes from GeyserMC, even if that API would serve it.
    const other = await h.call('install_addon', { project: 'exampleplugin' });
    assert.equal(other.isError, true);
    assert.ok(!h.mock.requests.some((q) => q.includes('/geysermc/v2/projects/exampleplugin')));
  } finally {
    await h.close();
  }
});

test('GitHub releases: only allowlisted NuVotifier, digest verified when published, plugin name enforced', async () => {
  const staging = paper('S');
  const nv = makeZip({ 'plugin.yml': 'name: Votifier\nversion: 2.7.3\nmain: com.vexsoftware.votifier.NuVotifierBukkit\n' });
  const gh: { tag: string; bytes: Uint8Array; digest?: 'none' | 'good' | 'bad' } = { tag: 'v2.7.3', bytes: nv, digest: 'none' };
  const h = await setup({ servers: { live0001: paper('L'), stag0001: staging }, github: { 'NuVotifier/NuVotifier': gh, 'Evil/Repo': gh } });
  try {
    const r = await h.call('install_addon', { project: 'nuvotifier' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /NuVotifier 2\.7\.3 from github/);
    assert.match(r.text, /UNVERIFIED/);
    assert.ok(staging.files.has('/plugins/NuVotifier-2.7.3.jar'));

    gh.digest = 'bad';
    const bad = await h.call('install_addon', { project: 'nuvotifier', source: 'github' });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /sha256 .* does not match/);

    gh.digest = 'none';
    gh.bytes = makeZip({ 'plugin.yml': 'name: SomethingElse\nversion: 1\nmain: x.Y\n' });
    const wrong = await h.call('install_addon', { project: 'nuvotifier', source: 'github' });
    assert.equal(wrong.isError, true);
    assert.match(wrong.text, /not Votifier/);

    // Projects that are not allowlisted never come from GitHub.
    const other = await h.call('install_addon', { project: 'Repo', source: 'github' });
    assert.equal(other.isError, true);
    assert.match(other.text, /only used for NuVotifier/);
    assert.ok(!h.mock.requests.some((q) => q.includes('/github/repos/Evil')));
  } finally {
    await h.close();
  }
});

test('set_server_property: owner setting, allowlisted keys only, live preview then confirm', async () => {
  const props = 'motd=Old\nserver-port=25565\nrcon.password=hunter2\nmax-players=20\n';
  const off = await setup({ staging: false, servers: { live0001: paper('L', { '/server.properties': props }) } });
  try {
    const r = await off.call('set_server_property', { key: 'motd', value: 'New', confirm: true });
    assert.equal(r.isError, true);
    assert.match(r.text, /ALLOW_EDIT_SERVER_PROPERTIES/);
  } finally {
    await off.close();
  }
  const live = paper('L', { '/server.properties': props });
  const h = await setup({ staging: false, editServerProperties: true, servers: { live0001: live } });
  const file = () => new TextDecoder().decode(live.files.get('/server.properties') as Uint8Array);
  try {
    for (const [key, value] of [['server-port', '1'], ['rcon.password', 'x'], ['enable-query', 'true'], ['online-mode', 'false'], ['max-players', 'lots'], ['motd', 'a\nrcon.password=x']]) {
      assert.equal((await h.call('set_server_property', { key, value, confirm: true })).isError, true, key);
    }
    const motd = String.raw`§aToXiiC SMP\nJava & Bedrock`; // literal backslash-n = second MOTD line
    const preview = await h.call('set_server_property', { key: 'motd', value: motd });
    assert.match(preview.text, /PREVIEW/);
    assert.match(preview.text, /- motd=Old/);
    assert.equal(file(), props);
    const done = await h.call('set_server_property', { key: 'motd', value: motd, confirm: true });
    assert.equal(done.isError, false, done.text);
    assert.equal(file(), `motd=${motd}\nserver-port=25565\nrcon.password=hunter2\nmax-players=20\n`);
    // Editing implies reading (secrets still redacted).
    const read = await h.call('read_file', { path: 'server.properties' });
    assert.equal(read.isError, false, read.text);
    assert.ok(!read.text.includes('hunter2'));
  } finally {
    await h.close();
  }
});

test('SpigotMC via Spiget: free plugin jars install as UNVERIFIED; premium, external and non-plugin files are refused', async () => {
  const staging = paper('S');
  const vote = makeZip({ 'plugin.yml': 'name: VotingPlugin\nversion: 7.1.1\nmain: com.bencodez.votingplugin.VotingPluginMain\n' });
  const h = await setup({
    servers: { live0001: paper('L'), stag0001: staging },
    spiget: {
      15358: { name: 'VotingPlugin', version: '7.1.1', bytes: vote, tested: ['1.20', '1.21'] },
      111: { name: 'Shiny Premium', version: '2.0', bytes: vote, premium: true },
      222: { name: 'Elsewhere', version: '1.0', bytes: vote, external: true },
      333: { name: 'NotAPlugin', version: '1.0', bytes: makeZip({ 'readme.txt': 'hi' }) },
    },
  });
  try {
    const r = await h.call('install_addon', { project: 'VotingPlugin' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /from spigotmc/);
    assert.match(r.text, /UNVERIFIED/);
    assert.ok(staging.files.has('/plugins/VotingPlugin-7.1.1.jar'));

    const prem = await h.call('install_addon', { project: '111' });
    assert.equal(prem.isError, true);
    assert.match(prem.text, /PREMIUM/);
    assert.match((await h.call('install_addon', { project: '222' })).text, /not hosted on SpigotMC/);
    assert.match((await h.call('install_addon', { project: '333' })).text, /not a Paper\/Bukkit plugin jar/);
    assert.ok(!staging.files.has('/plugins/NotAPlugin-1.0.jar'));
  } finally {
    await h.close();
  }
});

test('list_files: lists folders with depth, shows but never opens world folders, refuses protected paths', async () => {
  const h = await setup({ servers: { live0001: paper('L', { '/plugins/ExamplePlugin/items/a.yml': 'x: 1\n' }) }, staging: false });
  try {
    const root = await h.call('list_files', {});
    assert.equal(root.isError, false, root.text);
    assert.match(root.text, /\/plugins\//);
    assert.match(root.text, /\/world\/ {2}\(world folder: not listed\)/);
    assert.ok(!root.text.includes('level.dat'));

    const deep = await h.call('list_files', { path: 'plugins', depth: 2 });
    assert.match(deep.text, /\/plugins\/ExamplePlugin\/items\/a\.yml/);
    assert.match(deep.text, /\/plugins\/example-plugin\.jar {2}\(/);

    const shallow = await h.call('list_files', { path: 'plugins' });
    assert.ok(!shallow.text.includes('items/a.yml'));

    const world = await h.call('list_files', { path: 'world', depth: 3 });
    assert.equal(world.isError, true);
    assert.match(world.text, /world folder/);
    assert.equal((await h.call('list_files', { path: '../etc' })).isError, true);
  } finally {
    await h.close();
  }
});

test('EssentialsX dev builds: only on request, only EssentialsX modules, right module jar, plugin name enforced', async () => {
  const staging = paper('S', { '/plugins/EssentialsXChat-2.22.0.jar': makeZip({ 'plugin.yml': 'name: EssentialsChat\nversion: 2.22.0\nmain: x.Chat\n' }) });
  const core = makeZip({ 'plugin.yml': 'name: Essentials\nversion: 2.22.1-dev+28\nmain: x.Ess\n' });
  const chat = makeZip({ 'plugin.yml': 'name: EssentialsChat\nversion: 2.22.1-dev+28\nmain: x.Chat\n' });
  const ci = { number: 1833, jars: { 'EssentialsX-2.22.1-dev+28-f8724e2.jar': core, 'EssentialsXChat-2.22.1-dev+28-f8724e2.jar': chat } as Record<string, Uint8Array> };
  const h = await setup({ servers: { live0001: paper('L'), stag0001: staging }, essxCi: ci });
  try {
    const r = await h.call('install_addon', { project: 'EssentialsXChat', version: 'dev' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /EssentialsXChat 2\.22\.1-dev\+28-f8724e2 from essentialsx-ci/);
    assert.match(r.text, /UNVERIFIED: EssentialsX dev build \(EssentialsX #1833\)/);
    assert.ok(staging.files.has('/plugins/EssentialsXChat-2.22.1-dev+28-f8724e2.jar'));
    assert.ok(staging.files.has('/plugins/disabled/EssentialsXChat-2.22.0.jar'), 'old module moved to disabled/');

    const other = await h.call('install_addon', { project: 'luckperms', version: 'dev' });
    assert.equal(other.isError, true);
    assert.match(other.text, /only offered for EssentialsX/);

    ci.jars['EssentialsX-2.22.1-dev+28-f8724e2.jar'] = makeZip({ 'plugin.yml': 'name: NotEssentials\nversion: 1\nmain: x.Y\n' });
    const wrong = await h.call('install_addon', { project: 'EssentialsX', version: 'dev' });
    assert.equal(wrong.isError, true);
    assert.match(wrong.text, /not Essentials\b/);
  } finally {
    await h.close();
  }
});
