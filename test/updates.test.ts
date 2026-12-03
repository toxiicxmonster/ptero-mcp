// Update checks from boot messages, the boot-log finder, and update_addons.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { readAddon, type AddonInfo } from '../src/addons.ts';
import { PteroClient } from '../src/api.ts';
import { Panel } from '../src/panel.ts';
import { classifyNotices, classifyUrl, findBootLog, hashOnlyEntries, matchAddon, scanUpdateNotices } from '../src/updates.ts';
import { validateWebhook } from '../src/notify.ts';
import { makeZip } from './fixtures/make-fixtures.ts';
import { fixture, setup } from './harness.ts';
import { KEY, mockServer, startMockPanel } from './mock-panel.ts';

const BOOT_LOG = [
  '[11:59:58 INFO]: Starting minecraft server version 1.21.4',
  '[11:59:59 WARN]: *** Error, this build is outdated ***',
  '[11:59:59 WARN]: *** You are running an outdated version of Minecraft, which is 2 releases and 6 builds behind!',
  '[11:59:59 WARN]: *** Please download a new build from https://papermc.io/downloads/paper ***',
  '[12:00:05 INFO]: [EssentialsX] A new version of EssentialsX is available: 2.21.0 (you have 2.20.1).',
  '[12:00:05 INFO]: [EssentialsX] Download: https://modrinth.com/plugin/essentialsx',
  '[12:00:06 INFO]: [AdvancedEnchantments] New update available! https://builtbybit.com/resources/advancedenchantments.12345/',
  '[12:00:06 WARN]: [DeluxeCombat] A new version is available. Download it at https://www.spigotmc.org/resources/deluxecombat.63970/',
  '[12:00:07 INFO]: [LuckPerms] You are running the latest version.',
  '[12:00:07 INFO]: [Vault] Checking for updates...',
  '[12:00:08 INFO]: [ExamplePlugin] An update is available: 1.3.0',
  '[12:00:09 INFO]: [GeyserMC] No updates found.',
  '[12:00:10 INFO]: Done (12.0s)! For help, type "help"',
].join('\n');

const addon = (name: string, version: string, extra: Partial<AddonInfo> = {}): AddonInfo => ({ file: `plugins/${name}.jar`, kind: 'bukkit-plugin', id: name.toLowerCase(), name, version, ...extra });

test('scanUpdateNotices finds update lines and skips "up to date" ones', () => {
  const n = scanUpdateNotices(BOOT_LOG);
  assert.deepEqual(n.map((x) => x.source), ['server software', 'EssentialsX', 'AdvancedEnchantments', 'DeluxeCombat', 'ExamplePlugin']);
  assert.equal(n[0]!.url, 'https://papermc.io/downloads/paper');
  assert.equal(n[1]!.url, 'https://modrinth.com/plugin/essentialsx'); // from the banner's next line
  assert.deepEqual(n[1]!.versions, ['2.21.0', '2.20.1']);
});

test('class-name logger prefixes are matched by package, and unprefixed banner lines are not merged', () => {
  const log = [
    '[12:00:05 INFO]: [com.fastasyncworldedit.core.util.UpdateNotification] A new release for FastAsyncWorldEdit is available: 2.16.2. You are currently on 2.16.0.',
    '[12:00:05 INFO]: [com.fastasyncworldedit.core.util.UpdateNotification] Download from https://modrinth.com/plugin/fastasyncworldedit',
    '[12:00:05 INFO]:        |__)   LuckPerms v5.5.17',
  ].join('\n');
  const n = scanUpdateNotices(log);
  assert.equal(n.length, 1);
  assert.equal(n[0]!.url, 'https://modrinth.com/plugin/fastasyncworldedit');
  assert.ok(!n[0]!.message.includes('LuckPerms'));
  const fawe = addon('FastAsyncWorldEdit', '2.16.0', { packages: ['com.fastasyncworldedit.bukkit'] });
  const [e] = classifyNotices(n, [fawe, addon('LuckPerms', '5.5.17')]);
  assert.deepEqual([e!.name, e!.installed, e!.update, e!.project], ['FastAsyncWorldEdit', '2.16.0', 'auto', 'fastasyncworldedit']);
});

test('hashOnlyEntries finds quiet plugins with a newer Modrinth version', () => {
  const a = addon('Quiet', '1.0', { sha512: 'h1' });
  const b = addon('Ignored', '1.0', { sha512: 'h2' });
  const latest = new Map([['h1', { projectId: 'P1', version: '1.1' }], ['h2', { projectId: 'P2', version: '2.0' }]]);
  const out = hashOnlyEntries([a, b], latest, [], { ignored: { source: 'ignore' } });
  assert.deepEqual(out.map((e) => [e.name, e.update, e.project]), [['Quiet', 'auto', 'P1']]);
});

test('classifyUrl', () => {
  assert.deepEqual(classifyUrl('https://modrinth.com/plugin/essentialsx'), { source: 'modrinth', project: 'essentialsx', site: 'Modrinth' });
  assert.deepEqual(classifyUrl('https://hangar.papermc.io/EssentialsX/Essentials'), { source: 'hangar', project: 'Essentials', site: 'Hangar' });
  assert.equal(classifyUrl('https://builtbybit.com/resources/x.1/').paid, true);
  assert.equal(classifyUrl('https://polymart.org/resource/x.1').paid, true);
  assert.deepEqual(classifyUrl('https://www.spigotmc.org/resources/x.1/'), { source: 'spigotmc', project: '1', site: 'SpigotMC' });
  assert.equal(classifyUrl('https://www.spigotmc.org/threads/x.5/').paid, 'maybe');
  assert.deepEqual(classifyUrl(undefined), {});
});

test('classifyNotices: auto via link or hash, paid flagged, overrides win', () => {
  const example = readAddon('plugins/example-plugin.jar', fixture('example-plugin.jar'));
  const addons = [addon('Essentials', '2.20.1'), addon('AdvancedEnchantments', '9.1'), addon('DeluxeCombat', '1.40'), example];
  assert.equal(matchAddon('EssentialsX', addons)?.name, 'Essentials');
  const entries = classifyNotices(scanUpdateNotices(BOOT_LOG), addons, { deluxecombat: { source: 'manual', url: 'https://example.test/my-purchases', note: 'bought on Polymart' } },
    new Map([[example.sha512!, { projectId: 'EXAMPLEID', version: '1.3.0' }]]));
  const by = Object.fromEntries(entries.map((e) => [e.name, e]));
  assert.equal(by['server software']!.update, 'manual');
  assert.deepEqual([by.Essentials!.update, by.Essentials!.source, by.Essentials!.project, by.Essentials!.installed], ['auto', 'modrinth', 'essentialsx', '2.20.1']);
  assert.deepEqual([by.AdvancedEnchantments!.update, by.AdvancedEnchantments!.paid], ['manual', true]);
  assert.match(by.AdvancedEnchantments!.how, /PAID/);
  assert.match(by.DeluxeCombat!.how, /your override.*my-purchases.*Polymart/);
  assert.deepEqual([by.ExamplePlugin!.update, by.ExamplePlugin!.project], ['auto', 'EXAMPLEID']);
  const ignored = classifyNotices(scanUpdateNotices(BOOT_LOG), addons, { AdvancedEnchantments: { source: 'ignore' } });
  assert.equal(ignored.find((e) => e.name === 'AdvancedEnchantments')!.update, 'ignored');
});

test('findBootLog: follows daily rotation back to the boot day', async () => {
  const now = Date.parse('2026-12-03T15:00:00Z');
  const uptime = 3 * 86_400_000; // booted 2026-11-30
  const gz = (s: string) => new Uint8Array(gzipSync(s));
  const s = mockServer('S', 'Paper', {
    '/logs/latest.log': '[09:00:00 INFO]: [Foo] chat\n',
    '/logs/2026-11-30-1.log.gz': gz('[08:00:00 INFO]: Starting minecraft server version 1.21.3\n[08:00:05 INFO]: Done\n'),
    '/logs/2026-11-30-2.log.gz': gz(`${BOOT_LOG}\n[23:59:00 INFO]: more\n`),
    '/logs/2026-12-01-1.log.gz': gz('[00:00:01 INFO]: no boot here\n'),
  });
  const mock = await startMockPanel({ servers: { abc: s } });
  try {
    const panel = new Panel(new PteroClient({ panelUrl: mock.url, clientKey: KEY, retries: 0, log: () => {} }), 'abc');
    const r = await findBootLog(panel, uptime, now);
    assert.equal(r.path, 'logs/2026-11-30-2.log.gz');
    assert.ok(r.bootFound);
    assert.match(r.text, /version 1\.21\.4/);
    assert.equal(mock.requests.filter((q) => q.includes('files/list') && q.includes('logs')).length, 1, 'lists logs/ exactly once');
    assert.ok(!mock.requests.some((q) => q.includes('2026-11-29')), 'only reads files dated around the boot');
  } finally {
    await mock.close();
  }
});

test('webhook validation only accepts Discord webhooks', () => {
  validateWebhook('https://discord.com/api/webhooks/1/abc');
  for (const bad of ['http://discord.com/api/webhooks/1/abc', 'https://evil.test/api/webhooks/1', 'https://discord.com/other', 'nope']) assert.throws(() => validateWebhook(bad));
});

test('check_updates + update_addons end to end on staging, with Discord notify', async () => {
  const pluginJar = (name: string, v: string) => makeZip({ 'plugin.yml': `name: ${name}\nversion: ${v}\nmain: com.example.${name.toLowerCase()}.Main\n` });
  const staging = mockServer('S', 'Paper', {
    '/server.jar': 'x', '/eula.txt': 'x', '/config/paper-global.yml': 'x', '/versions/1.21.4/paper.jar': 'x',
    '/logs/latest.log': BOOT_LOG,
    '/plugins/Essentials.jar': pluginJar('Essentials', '2.20.1'),
    '/plugins/AdvancedEnchantments.jar': pluginJar('AdvancedEnchantments', '9.1'),
  });
  const h = await setup({
    webhook: true,
    servers: { live0001: mockServer('L', 'Paper', { '/server.jar': 'x' }), stag0001: staging },
    modrinth: { essentialsx: { title: 'EssentialsX', versions: [{ version: '2.21.0', loaders: ['paper'], gameVersions: ['1.21.4'], fileName: 'EssentialsX-2.21.0.jar', bytes: pluginJar('Essentials', '2.21.0') }] } },
  });
  try {
    const report = JSON.parse((await h.call('check_updates', { notify: true })).text);
    // auto: EssentialsX (Modrinth link), DeluxeCombat (SpigotMC resource link, via Spiget)
    // manual: server software, AdvancedEnchantments (paid), ExamplePlugin (not installed here, no link)
    assert.match(report.summary, /2 auto-updatable.*3 need a manual update \(1 paid\)/);
    assert.equal(report.notification, 'sent to Discord');
    assert.equal(h.mock.webhooks.length, 1);
    assert.match(h.mock.webhooks[0]!, /AdvancedEnchantments\*\* 💰 PAID/);
    assert.ok(!JSON.stringify(report).includes('secret-webhook-token'));

    const r = await h.call('update_addons');
    assert.equal(r.isError, false, r.text);
    assert.ok(staging.files.has('/plugins/EssentialsX-2.21.0.jar'));
    assert.ok(staging.files.has('/plugins/disabled/Essentials.jar'));
    assert.ok(staging.files.has('/plugins/AdvancedEnchantments.jar'), 'paid plugin untouched');
    assert.match(r.text, /AdvancedEnchantments: PAID/);

    const live = await h.call('update_addons', { server: 'live' });
    assert.match(live.text, /STAGING only/);
  } finally {
    await h.close();
  }
});
