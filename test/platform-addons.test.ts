// list_addons and detect_platform, both ways: a Paper plugin server and a Fabric mod server.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readAddon } from '../src/addons.ts';
import { decidePlatform } from '../src/platform.ts';
import { analyzeCrashReport, analyzeLog } from '../src/diagnose.ts';
import { fixture, setup } from './harness.ts';
import { EDITOR_CAP, mockServer } from './mock-panel.ts';
import { makeZip } from './fixtures/make-fixtures.ts';

test('fixture jars parse', () => {
  const p = readAddon('plugins/example-plugin.jar', fixture('example-plugin.jar'));
  assert.deepEqual([p.kind, p.name, p.version, p.packages], ['bukkit-plugin', 'ExamplePlugin', '1.2.3', ['com.example.exampleplugin']]);
  const m = readAddon('mods/example-fabric-mod.jar', fixture('example-fabric-mod.jar'));
  assert.deepEqual([m.kind, m.id, m.name, m.version], ['fabric-mod', 'examplemod', 'Example Mod', '0.4.0+1.21.1']);
  assert.equal(readAddon('plugins/broken.jar', new Uint8Array([1, 2, 3])).kind, 'unknown');
});

const paperServer = () => mockServer('Paper SMP', 'Paper', {
  '/server.jar': 'x', '/eula.txt': 'eula=true', '/bukkit.yml': 'a: 1', '/spigot.yml': 'b: 2',
  '/config/paper-global.yml': 'c: 3', '/versions/1.21.4/paper-1.21.4.jar': 'x',
  '/plugins/example-plugin.jar': fixture('example-plugin.jar'),
  '/logs/latest.log': '[12:00:00 INFO]: Done (3.2s)!\n',
}, { MINECRAFT_VERSION: 'latest', SERVER_JARFILE: 'server.jar', BUILD_NUMBER: 'latest' });

const fabricServer = () => mockServer('Fabric', 'Fabric', {
  '/server.jar': 'x', '/eula.txt': 'eula=true', '/.fabric/server/1.21.1-server.jar': 'x', '/fabric-server-launcher.properties': 'x',
  '/mods/example-fabric-mod.jar': fixture('example-fabric-mod.jar'),
  '/logs/latest.log': '[12:00:00] [main/INFO]: Loading Minecraft 1.21.1 with Fabric Loader 0.16.9\n',
}, { MINECRAFT_VERSION: '1.21.1', FABRIC_VERSION: '0.16.9' });

test('detect_platform and list_addons on a Paper plugin server', async () => {
  const h = await setup({ servers: { live0001: paperServer(), stag0001: paperServer() } });
  try {
    const pf = JSON.parse((await h.call('detect_platform', { server: 'staging' })).text);
    assert.equal(pf.platform, 'paper');
    assert.equal(pf.mcVersion, '1.21.4'); // from versions/, since MINECRAFT_VERSION is "latest" and latest.log has no boot lines
    assert.deepEqual(pf.addonDirs, ['plugins']);
    const addons = JSON.parse((await h.call('list_addons')).text);
    assert.deepEqual(addons.plugins.map((a: any) => [a.name, a.version]), [['ExamplePlugin', '1.2.3']]);
    assert.equal(addons.mods, 'no mods/ folder');
  } finally {
    await h.close();
  }
});

test('detect_platform and list_addons on a Fabric mod server', async () => {
  const h = await setup({ servers: { live0001: fabricServer(), stag0001: fabricServer() } });
  try {
    const pf = JSON.parse((await h.call('detect_platform')).text);
    assert.equal(pf.platform, 'fabric');
    assert.equal(pf.mcVersion, '1.21.1');
    assert.equal(pf.loaderVersion, '0.16.9');
    const addons = JSON.parse((await h.call('list_addons')).text);
    assert.deepEqual(addons.mods.map((a: any) => [a.name, a.version, a.kind]), [['Example Mod', '0.4.0+1.21.1', 'fabric-mod']]);
    assert.equal(addons.plugins, 'no plugins/ folder');
  } finally {
    await h.close();
  }
});

test('list_addons reads jars above the panel editor cap through the signed download', async () => {
  const big = makeZip({ 'plugin.yml': 'name: BigPlugin\nversion: 9.9\nmain: com.big.Main\n', 'padding.bin': 'x'.repeat(EDITOR_CAP + 10) });
  const s = paperServer();
  s.files.set('/plugins/BigPlugin.jar', big);
  const h = await setup({ servers: { live0001: paperServer(), stag0001: s } });
  try {
    const addons = JSON.parse((await h.call('list_addons')).text);
    assert.ok(addons.plugins.some((a: any) => a.name === 'BigPlugin' && a.version === '9.9'), JSON.stringify(addons));
    assert.ok(h.mock.requests.some((q) => q.startsWith('GET /download/file')));
  } finally {
    await h.close();
  }
});

test('platform decision covers the other loaders', () => {
  const d = (s: Parameters<typeof decidePlatform>[0]) => decidePlatform(s).platform;
  assert.equal(d({ root: ['purpur.yml', 'plugins/', 'spigot.yml'], eggName: 'Paper' }), 'purpur');
  assert.equal(d({ root: ['mods/', 'libraries/'], librariesNet: ['neoforged/'], eggName: 'Minecraft' }), 'neoforge');
  assert.equal(d({ root: ['mods/', 'libraries/'], librariesNet: ['minecraftforge/'] }), 'forge');
  assert.equal(d({ root: ['mods/', '.quilt/', 'quilt-server-launch.jar'] }), 'quilt');
  assert.equal(d({ root: ['plugins/', 'spigot.yml', 'bukkit.yml'] }), 'spigot');
  assert.equal(d({ root: ['server.jar', 'eula.txt'] }), 'vanilla');
  // Paper 26.x ships libraries/net/neoforged: must not look like NeoForge
  const paper26 = decidePlatform({ root: ['plugins/', 'libraries/', 'versions/'], librariesNet: ['neoforged/', 'kyori/'], eggName: 'Paper', configDir: ['paper-global.yml'], versionsDir: ['26.2/'] });
  assert.equal(paper26.platform, 'paper');
  assert.equal(paper26.mcVersion, '26.2');
  assert.ok(!paper26.evidence.some((e) => e.includes('neoforge')));
  assert.equal(decidePlatform({ root: [], ping: { version: 'Paper 1.21.10' } }).mcVersion, '1.21.10');
  assert.equal(decidePlatform({ root: [], versionsDir: ['1.21.4/', '1.21.10/', '1.9/'] }).mcVersion, '1.21.10');
});

test('diagnose: names the failing plugin and the mod in a crash report', () => {
  const log = [
    '[12:00:01 ERROR]: Error occurred while enabling ExamplePlugin v1.2.3 (Is it up to date?)',
    'java.lang.NullPointerException: Cannot invoke "String.length()" because "x" is null',
    '\tat com.example.exampleplugin.ExamplePlugin.onEnable(ExamplePlugin.java:42)',
    '\tat org.bukkit.plugin.java.JavaPlugin.setEnabled(JavaPlugin.java:288)',
    '[12:00:02 ERROR]: Could not load \'plugins/Broken.jar\' in folder \'plugins\'',
    'org.bukkit.plugin.InvalidDescriptionException: Invalid plugin.yml',
    '\tat org.bukkit.plugin.java.JavaPluginLoader.getPluginDescription(JavaPluginLoader.java:184)',
    '[12:05:00 WARN]: [Server thread] Task #5 for ExamplePlugin generated an exception',
    'java.lang.IllegalStateException: boom',
    '\tat com.example.exampleplugin.Task.run(Task.java:9)',
    '[12:05:01 WARN]: [Server thread] Task #5 for ExamplePlugin generated an exception',
    'java.lang.IllegalStateException: boom',
    '\tat com.example.exampleplugin.Task.run(Task.java:9)',
  ].join('\n');
  const addons = [readAddon('plugins/example-plugin.jar', fixture('example-plugin.jar'))];
  const probs = analyzeLog(log, addons);
  assert.deepEqual(probs.map((p) => [p.kind, p.suspect, p.count]), [
    ['enable-failed', 'ExamplePlugin', 1],
    ['load-failed', 'Broken.jar', 1],
    ['exception', 'ExamplePlugin', 2],
  ]);
  assert.ok(probs[0]!.frames[0]!.includes('ExamplePlugin.onEnable'));

  const crash = analyzeCrashReport([
    '---- Minecraft Crash Report ----',
    'Description: Mod loading error has occurred',
    '',
    'java.lang.RuntimeException: Mixin apply failed',
    '\tat net.example.examplemod.mixin.Foo.bar(Foo.java:1)',
    '\tat net.minecraft.server.Main.main(Main.java:1)',
    'Suspected Mods: ',
    '\tExample Mod (examplemod), Version: 0.4.0',
  ].join('\n'), [readAddon('mods/example-fabric-mod.jar', fixture('example-fabric-mod.jar'))]);
  assert.equal(crash.suspect, 'Example Mod (examplemod), Version: 0.4.0');
  assert.match(crash.message, /Mod loading error/);
});
