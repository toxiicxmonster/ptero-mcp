import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addonJarPath, checkCommand, GuardError, normalizePath, readablePath, redactConfigSecrets, REDACTION_MARKER, SessionLimits, writablePath,
} from '../src/guards.ts';
import { makeRedactor } from '../src/api.ts';
import { loadConfig, ConfigError } from '../src/config.ts';

const refused = (fn: () => unknown) => assert.throws(fn, GuardError);

test('path guard: normalizes and refuses traversal', () => {
  assert.equal(normalizePath('plugins//Essentials/./config.yml'), '/plugins/Essentials/config.yml');
  assert.equal(normalizePath('\\config\\paper-global.yml'), '/config/paper-global.yml');
  for (const bad of ['../etc/passwd', 'config/../../x', 'plugins/a/../../server.properties', '..', 'C:/Windows', '', 'a\nb', 'a\0b', '/', '.']) {
    refused(() => normalizePath(bad));
  }
});

test('path guard: worlds and protected files are refused for reads and writes', () => {
  for (const p of ['world/level.dat', 'world_nether/DIM-1/x', 'world_the_end', '/world.old/region/r.0.0.mca', 'World-backup/x', 'server.properties',
    'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json', 'config/../ops.json', 'plugins/Foo/ops.json']) {
    refused(() => readablePath(p));
    refused(() => writablePath(p));
  }
  assert.equal(readablePath('worldedit/config.yml'.replace('worldedit', 'plugins/WorldEdit')), '/plugins/WorldEdit/config.yml');
  assert.equal(readablePath('logs/latest.log'), '/logs/latest.log');
});

test('path guard: write allowlist', () => {
  for (const ok of ['config/paper-global.yml', 'config/sodium/options.json', 'defaultconfigs/ftbchunks.snbt', 'datapacks/my/pack.mcmeta',
    'plugins/Essentials/config.yml', 'plugins/LuckPerms/sub/x.json', 'bukkit.yml', 'spigot.yml', 'paper-global.yml', 'paper-world-defaults.yml', 'purpur.yml']) {
    assert.ok(writablePath(ok).startsWith('/'), ok);
  }
  for (const bad of ['plugins/Essentials.jar', 'plugins/Foo/lib/evil.jar', 'mods/x.jar', 'config/x.jar', 'plugins/config.yml', 'plugins/Foo/data.db',
    'eula.txt', 'server.jar', 'start.sh', 'logs/latest.log', 'commands.yml', 'world/datapacks/x/pack.mcmeta', 'config']) {
    refused(() => writablePath(bad));
  }
});

test('addon jar paths', () => {
  assert.deepEqual(addonJarPath('plugins/Foo.jar'), { dir: 'plugins', name: 'Foo.jar', path: '/plugins/Foo.jar' });
  assert.equal(addonJarPath('mods/sodium-0.6.jar').dir, 'mods');
  for (const bad of ['plugins/sub/Foo.jar', 'plugins/Foo.yml', 'libraries/x.jar', 'server.jar', '../plugins/x.jar']) refused(() => addonJarPath(bad));
});

test('command blocklist', () => {
  for (const bad of ['stop', '/stop', '  STOP  ', 'minecraft:stop', 'restart', 'reload', 'rl', 'op Steve', 'deop Steve', 'ban Steve', 'ban-ip 1.2.3.4',
    'essentials:ban Steve', 'whitelist off', 'Whitelist  OFF', 'execute as @a run kill @s', 'executeif', 'say hi\nstop', '', '   ', 'x'.repeat(300)]) {
    refused(() => checkCommand(bad));
  }
  assert.equal(checkCommand('/say hello   world'), 'say hello world');
  assert.equal(checkCommand('whitelist add Steve'), 'whitelist add Steve');
  assert.equal(checkCommand('whitelist on'), 'whitelist on');
  assert.equal(checkCommand('list'), 'list');
  assert.equal(checkCommand('stopwatch start'), 'stopwatch start'); // only the exact word "stop" is blocked
});

test('WorldEdit double-slash commands keep both slashes; the blocklist still applies', () => {
  assert.equal(checkCommand('//pos1 0,64,0'), '//pos1 0,64,0');
  assert.equal(checkCommand('  //world   spawn '), '//world spawn');
  assert.equal(checkCommand('///paste'), '//paste');
  assert.equal(checkCommand('/say hi'), 'say hi'); // a single slash is still removed
  for (const bad of ['//stop', '///restart', '//op Steve', '//execute as @a run kill @s', '//minecraft:stop', '//whitelist off', '//', '///']) {
    refused(() => checkCommand(bad));
  }
});

test('config secrets are redacted', () => {
  const yml = 'BotToken: "abc.def"\npassword: hunter2\nname: Server\n  api-key: k123\nwebhook-url: https://x\nempty-token: ""\n';
  const out = redactConfigSecrets(yml);
  assert.ok(!out.includes('abc.def') && !out.includes('hunter2') && !out.includes('k123') && !out.includes('https://x'));
  assert.ok(out.includes('name: Server'));
  assert.ok(out.includes(REDACTION_MARKER));
  assert.equal(redactConfigSecrets('{\n  "token": "zzz",\n  "x": 1\n}'), `{\n  "token": "${REDACTION_MARKER}",\n  "x": 1\n}`);
});

test('API key and tokens are redacted from log lines', () => {
  const r = makeRedactor(['ptlc_SECRETSECRET']);
  const s = r('Authorization: Bearer ptlc_SECRETSECRET url=https://w:8080/download?token=eyJabcdefghij.eyJx.y&x=1 other ptlc_OTHERKEY1');
  assert.ok(!s.includes('SECRETSECRET') && !s.includes('OTHERKEY1') && !s.includes('eyJabcdefghij'), s);
});

test('power cooldown and write cap', () => {
  let now = 1_000_000;
  const l = new SessionLimits(2, 30_000, () => now);
  l.checkPower();
  l.markPower();
  now += 10_000;
  assert.throws(() => l.checkPower(), /cooldown.*20s/);
  now += 20_001;
  l.checkPower();
  l.useWrite();
  l.useWrite();
  assert.throws(() => l.useWrite(), /write cap \(2\)/);
  assert.equal(l.usage, '2/2');
});

test('write cap can be unlimited', () => {
  const l = new SessionLimits(Infinity);
  for (let i = 0; i < 1000; i++) l.useWrite();
  assert.equal(l.writesUsed, 1000);
  assert.equal(l.usage, '1000 (unlimited)');
});

test('MAX_WRITES_PER_SESSION: 1-500, "unlimited", default 20', () => {
  const base = { PTERO_URL: 'https://panel.test', PTERO_CLIENT_KEY: 'ptlc_abcdefgh', LIVE_SERVER_ID: 'aaaa1111' };
  assert.equal(loadConfig(base).maxWritesPerSession, 20);
  assert.equal(loadConfig({ ...base, MAX_WRITES_PER_SESSION: ' ' }).maxWritesPerSession, 20);
  assert.equal(loadConfig({ ...base, MAX_WRITES_PER_SESSION: '500' }).maxWritesPerSession, 500);
  assert.equal(loadConfig({ ...base, MAX_WRITES_PER_SESSION: 'unlimited' }).maxWritesPerSession, Infinity);
  assert.equal(loadConfig({ ...base, MAX_WRITES_PER_SESSION: ' Unlimited ' }).maxWritesPerSession, Infinity);
  for (const bad of ['0', '501', '2.5', 'abc', 'infinity', '-1']) {
    assert.throws(() => loadConfig({ ...base, MAX_WRITES_PER_SESSION: bad }), /1 to 500, or "unlimited"/, bad);
  }
});

test('config fails fast and defaults to read-only', () => {
  const base = { PTERO_URL: 'https://panel.test', PTERO_CLIENT_KEY: 'ptlc_abcdefgh', LIVE_SERVER_ID: 'aaaa1111' };
  assert.equal(loadConfig(base).readOnly, true);
  assert.equal(loadConfig({ ...base, READ_ONLY: 'false' }).readOnly, false);
  assert.throws(() => loadConfig({ ...base, READ_ONLY: 'nope' }), ConfigError);
  assert.throws(() => loadConfig({ PTERO_URL: 'https://panel.test' }), /PTERO_CLIENT_KEY, LIVE_SERVER_ID/);
  assert.throws(() => loadConfig({ ...base, PTERO_CLIENT_KEY: 'ptla_admin' }), /ptlc_/);
  assert.throws(() => loadConfig({ ...base, PTERO_URL: 'http://panel.test' }), /https/);
  assert.throws(() => loadConfig({ ...base, STAGING_SERVER_ID: 'aaaa1111' }), /different/);
});
