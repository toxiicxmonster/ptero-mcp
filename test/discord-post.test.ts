// post_update: owner-configured dev and public Discord channels. Preview first, secrets never echoed,
// mentions disabled, long text split, and the public channel never gets automatic reports.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitMessage } from '../src/notify.ts';
import { setup } from './harness.ts';
import { mockServer } from './mock-panel.ts';

const servers = () => ({ live0001: mockServer('L', 'Paper', { '/server.jar': 'x', '/logs/latest.log': '[00:00:00 INFO]: Starting minecraft server version 1.21.4' }) });

test('splitMessage keeps parts under the limit and prefers line breaks', () => {
  const text = Array.from({ length: 60 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
  const parts = splitMessage(text, 1900);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 1900);
  assert.equal(parts.join('\n'), text);
  assert.deepEqual(splitMessage('short'), ['short']);
});

test('post_update previews, then posts to the chosen channel only', async () => {
  const h = await setup({ webhook: true, publicWebhook: true, staging: false, servers: servers() });
  try {
    const prev = await h.call('post_update', { channel: 'public', message: 'New lamps! @everyone' });
    assert.match(prev.text, /PREVIEW ONLY/);
    assert.equal(h.mock.webhookCalls.length, 0);
    const ok = await h.call('post_update', { channel: 'public', message: 'New lamps! @everyone', confirm: true });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(h.mock.webhookCalls.length, 1);
    const call = h.mock.webhookCalls[0]!;
    assert.match(call.path, /\/456\//);
    assert.deepEqual(call.body.allowed_mentions, { parse: [] });
    assert.equal(call.body.username, undefined); // the webhook's own name is kept for the public channel
    assert.ok(!ok.text.includes('public-webhook-token'));

    await h.call('post_update', { channel: 'dev', message: 'x'.repeat(4000), confirm: true });
    const dev = h.mock.webhookCalls.slice(1);
    assert.equal(dev.length, 3);
    for (const c of dev) assert.match(c.path, /\/123\//);
  } finally {
    await h.close();
  }
});

test('post_update refuses a channel with no webhook and is not registered without any', async () => {
  const h = await setup({ webhook: true, staging: false, servers: servers() });
  try {
    const r = await h.call('post_update', { channel: 'public', message: 'hi', confirm: true });
    assert.equal(r.isError, true);
    assert.match(r.text, /No public webhook/);
    assert.equal(h.mock.webhookCalls.length, 0);
  } finally {
    await h.close();
  }
  const none = await setup({ staging: false, servers: servers() });
  try {
    const tools = (await none.client.listTools()).tools.map((t) => t.name);
    assert.ok(!tools.includes('post_update'));
  } finally {
    await none.close();
  }
});

test('check_updates notify never goes to the public channel', async () => {
  const h = await setup({ publicWebhook: true, staging: false, servers: servers() });
  try {
    const r = JSON.parse((await h.call('check_updates', { notify: true })).text);
    assert.match(r.notification, /not sent/);
    assert.equal(h.mock.webhookCalls.length, 0);
  } finally {
    await h.close();
  }
});
