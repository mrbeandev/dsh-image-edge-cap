import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL_MODELS, limitImages, migrateLegacyRule, providerRule, resolveLimits } from '../cap.mjs';
import { wrapRuntime } from '../index.mjs';

const img = id => ({ type: 'image', attachment: { attachmentId: `sha256:${id}`, width: 100, height: 100 } });
const user = (...content) => ({ role: 'user', content });
const tool = (...content) => ({ role: 'tool', content });
const ids = messages => messages.flatMap(m => m.content.filter(b => b.type === 'image' && b.offloaded !== true).map(b => b.attachment.attachmentId.slice(7)));
const dropped = messages => messages.flatMap(m => m.content.filter(b => b.type === 'image' && b.offloaded === true).map(b => b.attachment.attachmentId.slice(7)));

test('resolveLimits: model value wins, then the provider "all models" value', () => {
  const limits = { cf: { models: {
    [ALL_MODELS]: { maxImageEdge: 2000, maxImages: 32 },
    'big-model': { maxImages: 100 },
    'no-cap': { maxImageEdge: 0 },
    'all-off': { maxImageEdge: 0, maxImages: 0 },
  } } };
  assert.deepEqual(resolveLimits(limits, {}, 'cf', 'any'), { maxImageEdge: 2000, maxImages: 32 });
  assert.deepEqual(resolveLimits(limits, {}, 'cf', 'big-model'), { maxImageEdge: 2000, maxImages: 100 });
  assert.deepEqual(resolveLimits(limits, {}, 'cf', 'no-cap'), { maxImages: 32 }, '0 turns the edge off for that model');
  assert.equal(resolveLimits(limits, {}, 'cf', 'all-off'), undefined);
  assert.equal(resolveLimits(limits, {}, 'other', 'any'), undefined);
});

test('resolveLimits: a single model only, nothing for the rest of the provider', () => {
  const limits = { cf: { models: { '@cf/deepseek-ai/deepseek-v4.1-flash-1017': { maxImages: 32 } } } };
  assert.deepEqual(resolveLimits(limits, {}, 'cf', '@cf/deepseek-ai/deepseek-v4.1-flash-1017'), { maxImages: 32 });
  assert.equal(resolveLimits(limits, {}, 'cf', '@cf/zai-org/glm-5.3'), undefined);
});

test('resolveLimits: 0.1.x rules still apply until the provider is saved in the new form', () => {
  const legacy = {
    router: { mode: 'selected', models: ['cc/a', 'cc/b'], maxImageEdge: 2000 },
    anthropic: { mode: 'all', models: [], maxImageEdge: 1568 },
  };
  assert.deepEqual(resolveLimits({}, legacy, 'router', 'cc/a'), { maxImageEdge: 2000 });
  assert.equal(resolveLimits({}, legacy, 'router', 'cx/gpt'), undefined);
  assert.deepEqual(resolveLimits({}, legacy, 'anthropic', 'x'), { maxImageEdge: 1568 });
  // A provider saved in the new form overrides its 0.1.x rule completely.
  assert.equal(resolveLimits({ router: { models: {} } }, legacy, 'router', 'cc/a'), undefined);
  assert.deepEqual(resolveLimits({ router: { models: { 'cc/b': { maxImages: 5 } } } }, legacy, 'router', 'cc/b'), { maxImages: 5 });
});

test('migrateLegacyRule / providerRule', () => {
  assert.deepEqual(migrateLegacyRule({ mode: 'all', maxImageEdge: 1500 }), { models: { '*': { maxImageEdge: 1500 } } });
  assert.deepEqual(migrateLegacyRule({ mode: 'selected', models: ['a', '', 7, '*'] }), { models: { a: { maxImageEdge: 2000 } } });
  assert.equal(migrateLegacyRule({ mode: 'off', models: ['a'] }), undefined);
  assert.equal(migrateLegacyRule({ mode: 'selected', models: [] }), undefined);
  assert.equal(migrateLegacyRule(null), undefined);
  assert.equal(providerRule(null, null, 'p'), undefined);
  assert.deepEqual(providerRule({ p: { models: 'bad' } }, {}, 'p'), { models: {} });
});

test('resolveLimits ignores malformed values', () => {
  const limits = { p: { models: { '*': { maxImageEdge: 5, maxImages: -1 }, m: { maxImageEdge: 1.5, maxImages: 'x' }, n: null } } };
  assert.equal(resolveLimits(limits, {}, 'p', 'm'), undefined);
  assert.equal(resolveLimits(limits, {}, 'p', 'n'), undefined);
  assert.equal(resolveLimits({ ['__proto__']: { models: { '*': { maxImages: 1 } } } }, {}, 'toString', 'x'), undefined);
});

test('limitImages: the Cloudflare case, 33 distinct images with a limit of 32 keeps the newest 32', () => {
  const messages = Array.from({ length: 33 }, (_, i) => user({ type: 'text', text: `shot ${i}` }, img(`i${i}`)));
  const out = limitImages(messages, 32);
  assert.equal(out.total, 33);
  assert.equal(out.kept, 32);
  assert.deepEqual(dropped(out.messages), ['i0']);
  assert.equal(new Set(ids(out.messages)).size, 32);
  assert.equal(out.messages[0].content[0].text, 'shot 0', 'the text around a dropped image stays');
  assert.equal(out.messages[1], messages[1], 'untouched messages keep their identity');
});

test('limitImages counts distinct images; a resent image counts once at its newest position', () => {
  const messages = [user(img('a')), tool(img('b')), user(img('c')), tool(img('a'))];
  const out = limitImages(messages, 2);
  // Distinct: a (newest at #3), b (#1), c (#2) → keep a and c, drop b.
  assert.deepEqual(dropped(out.messages), ['b']);
  assert.deepEqual(ids(out.messages), ['a', 'c', 'a']);
  const same = Array.from({ length: 50 }, () => user(img('dup')));
  assert.equal(limitImages(same, 32).messages, same, '50 copies of one image are 1 distinct image');
});

test('limitImages: under the limit or invalid limit returns the same array', () => {
  const messages = [user(img('a')), user(img('b'))];
  assert.equal(limitImages(messages, 2).messages, messages);
  assert.equal(limitImages(messages, 0).messages, messages);
  assert.equal(limitImages(messages, 1.5).messages, messages);
  assert.equal(limitImages(null, 3).messages, null);
});

test('limitImages: images DSH already offloaded are not counted and stay offloaded', () => {
  const messages = [user({ ...img('old'), offloaded: true }), user(img('a')), user(img('b')), user(img('c'))];
  const out = limitImages(messages, 2);
  assert.equal(out.total, 3);
  assert.deepEqual(dropped(out.messages), ['old', 'a']);
});

test('limitImages never mutates frozen DSH requests and returns frozen copies', () => {
  const deepFreeze = v => { if (v && typeof v === 'object') { Object.freeze(v); Object.values(v).forEach(deepFreeze); } return v; };
  const messages = deepFreeze([user(img('a'), img('b')), user(img('c'))]);
  const out = limitImages(messages, 1);
  assert.ok(Object.isFrozen(out.messages));
  assert.ok(Object.isFrozen(out.messages[0]) && Object.isFrozen(out.messages[0].content[0]));
  assert.equal(messages[0].content[0].offloaded, undefined, 'input untouched');
  assert.deepEqual(dropped(out.messages), ['a', 'b']);
});

test('wrapRuntime applies the limit after forAdapter, per route, and restores cleanly', () => {
  class Runtime { forAdapter(options) { return options; } }
  const runtime = new Runtime();
  const events = [];
  const restore = wrapRuntime(runtime, (provider, model) => (provider === 'cf' && model === 'ds' ? 1 : undefined),
    (provider, model, total, kept) => events.push([provider, model, total, kept]));
  const request = { provider: 'cf', model: 'ds', messages: [user(img('a')), user(img('b'))] };
  const out = runtime.forAdapter(request, {});
  assert.deepEqual(dropped(out.messages), ['a']);
  assert.deepEqual(events, [['cf', 'ds', 2, 1]]);
  const other = { provider: 'cf', model: 'glm', messages: request.messages };
  assert.equal(runtime.forAdapter(other, {}), other, 'other models are untouched');
  assert.equal(wrapRuntime(runtime, () => 1)(), undefined, 'a second wrap is a no-op');
  restore();
  assert.equal(Object.hasOwn(runtime, 'forAdapter'), false);
  assert.equal(runtime.forAdapter(request, {}), request);
});

test('wrapRuntime: a throwing limit lookup leaves the request untouched; missing seam returns undefined', () => {
  const runtime = { forAdapter: options => options };
  wrapRuntime(runtime, () => { throw new Error('boom'); });
  const request = { provider: 'p', model: 'm', messages: [user(img('a'))] };
  assert.equal(runtime.forAdapter(request), request);
  assert.equal(wrapRuntime({}, () => 1), undefined);
  assert.equal(wrapRuntime(undefined, () => 1), undefined);
});
