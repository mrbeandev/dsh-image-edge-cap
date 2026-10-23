import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createClientPlugin } from '../client/index.mjs';

/** Minimal store with the shape of a config form. */
function store(initial) {
  let snapshot = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => snapshot,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    set(next) { snapshot = next; for (const fn of listeners) fn(); },
  };
}

const REGISTERED = [
  { id: 'a-router', name: 'a-router' },
  { id: 'cf', name: 'Cloudflare' },
];
const CATALOG = {
  default: { provider: 'a-router', model: 'cc/claude-a' },
  routableProviders: ['a-router', 'cf'],
  groups: [
    { id: 'a-router', name: 'a-router', models: [
      { id: 'cc/claude-a', name: 'Claude A' },
      { id: 'cc/claude-b', name: 'Claude B' },
      { id: 'cx/gpt-a', name: 'GPT A' },
    ] },
    { id: 'cf', name: 'Cloudflare', models: [
      { id: '@cf/deepseek-ai/deepseek-v4', name: 'DeepSeek V4' },
      { id: '@cf/zai/glm-5.3', name: 'GLM 5.3' },
    ] },
  ],
  failures: [],
};

/** Apply settings ops to a plain value, the way DSH's form does. */
function applyOps(value, ops) {
  const next = JSON.parse(JSON.stringify(value));
  for (const op of ops) {
    const [field, key] = op.path;
    next[field] ??= {};
    if (op.op === 'unset') delete next[field][key];
    else next[field][key] = op.value;
  }
  return next;
}

/** Fake React + fake DSH client services (configForms, DSH 0.2.0+). */
function harness({ value = {}, form: formState = {}, mutateImpl, remote = {} } = {}) {
  const mirror = store({ view: { writable: true, namespaces: [{ ns: 'include:dsh-image-edge-cap', value }] } });
  mirror.ensure = () => Promise.resolve();
  const form = store({ status: 'ready', value, revision: 4, writable: true, mode: 'host', ...formState });
  const calls = [];
  form.mutate = async (ops, revision) => {
    calls.push({ ops, revision });
    if (mutateImpl) return mutateImpl(ops, revision, form);
    const current = form.getSnapshot();
    form.set({ ...current, revision: current.revision + 1, value: applyOps(current.value, ops) });
    return true;
  };
  const events = new Map();
  const services = {
    remote: {
      llm: { listProviders: remote.listProviders ?? (async () => ({ ok: true, value: REGISTERED })) },
      session: { modelCatalog: remote.modelCatalog ?? (async () => ({ ok: true, value: CATALOG })) },
      $on(event, fn) { events.set(event, fn); return () => events.delete(event); },
    },
  };
  const formsRequested = [];
  services.configForms = { describe: () => mirror, get(ns) { formsRequested.push(ns); return form; } };

  let active;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState(initial) {
      const instance = active, index = instance.cursor++;
      if (!(index in instance.state)) instance.state[index] = typeof initial === 'function' ? initial() : initial;
      return [instance.state[index], next => {
        instance.state[index] = typeof next === 'function' ? next(instance.state[index]) : next;
      }];
    },
    useRef(initial) {
      const instance = active, index = instance.cursor++;
      return instance.state[index] ??= { current: initial };
    },
    useCallback(fn, deps) {
      const instance = active, index = instance.cursor++;
      const previous = instance.state[index];
      if (previous && deps.every((dep, i) => dep === previous.deps[i])) return previous.fn;
      instance.state[index] = { fn, deps };
      return fn;
    },
    useMemo(fn, deps) {
      const instance = active, index = instance.cursor++;
      const previous = instance.state[index];
      if (previous && deps.every((dep, i) => dep === previous.deps[i])) return previous.value;
      const value = fn();
      instance.state[index] = { value, deps };
      return value;
    },
    useEffect(fn, deps) {
      const instance = active, index = instance.cursor++;
      const previous = instance.state[index];
      const changed = !previous || !deps || deps.some((dep, i) => dep !== previous.deps[i]);
      if (!changed) return;
      instance.state[index] = { deps };
      instance.pendingEffects.push(() => { instance.state[index] = { deps, cleanup: fn() }; });
    },
    useId: () => `id-${active.cursor++}`,
    useSyncExternalStore(subscribe, getSnapshot) {
      const instance = active, index = instance.cursor++;
      if (!(index in instance.state)) instance.state[index] = subscribe(() => { instance.notifications++; });
      return getSnapshot();
    },
  };
  const plugin = createClientPlugin(name => { assert.equal(name, 'react'); return React; });
  const registrations = [];
  const ctx = {
    ...services,
    inject(names, callback) {
      if (names.every(name => name in services)) callback(ctx);
    },
    slots: {
      inject(name, callback) { assert.equal(name, 'plugins.bundle.config'); callback(); },
      register(options, view) { registrations.push({ options, view }); },
    },
  };
  plugin.apply(ctx);
  function page() {
    const instance = { state: [], cursor: 0, notifications: 0, pendingEffects: [] };
    const children = new Map();
    function expand(node, path) {
      if (node === null || node === undefined || typeof node !== 'object') return node;
      if (typeof node.type === 'function') {
        const key = `${path}/${node.type.name}:${node.props.key ?? node.props.section?.route ?? node.props.id ?? ''}`;
        if (!children.has(key)) children.set(key, { state: [], cursor: 0, notifications: 0, pendingEffects: [] });
        const child = children.get(key);
        const outer = active;
        active = child; child.cursor = 0;
        const tree = node.type(node.props);
        for (const effect of child.pendingEffects.splice(0)) effect();
        active = outer;
        return expand(tree, key);
      }
      return { ...node, children: node.children.map(child => expand(child, path)) };
    }
    const { options, view } = registrations[0];
    return {
      render() {
        active = instance; active.cursor = 0;
        const tree = view({ ...options.inject() });
        for (const effect of instance.pendingEffects.splice(0)) effect();
        return expand(tree, '');
      },
    };
  }
  return { plugin, registrations, page, calls, form, mirror, events, formsRequested };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
function nodes(tree, predicate) {
  if (!tree || typeof tree !== 'object') return [];
  return [...(predicate(tree) ? [tree] : []), ...(tree.children ?? []).flatMap(child => nodes(child, predicate))];
}
const textOf = tree => JSON.stringify(tree);
const sectionOf = (tree, route) => nodes(tree, n => n.props?.['data-provider'] === route)[0];
const toggleOf = section => nodes(section, n => n.type === 'button' && n.props['aria-expanded'] !== undefined)[0].props;
const rowOf = (section, model) => nodes(section, n => n.type === 'tr' && n.props['data-model'] === model)[0];
const inputsOf = row => nodes(row, n => n.type === 'input').map(n => n.props);
const buttonOf = (section, label) => nodes(section, n => n.type === 'button' && n.children.includes(label))[0]?.props;

async function loaded(h) {
  const p = h.page();
  p.render();
  await flush();
  return p;
}
/** Re-render and return the provider section, opening it if needed. */
function open(p, route) {
  let section = sectionOf(p.render(), route);
  if (toggleOf(section)['aria-expanded'] !== true) {
    toggleOf(section).onClick();
    section = sectionOf(p.render(), route);
  }
  return section;
}
function type(p, route, model, field, value) {
  const index = field === 'edge' ? 0 : 1;
  inputsOf(rowOf(open(p, route), model))[index].onChange({ currentTarget: { value } });
  return open(p, route);
}
async function save(p, route) {
  buttonOf(open(p, route), 'Save').onClick();
  await flush();
  await flush();
  return open(p, route);
}

test('registers this plugin\u2019s own page in the Plugins view, keyed by the package name', () => {
  const h = harness();
  assert.deepEqual(h.plugin.inject, ['slots', 'remote', 'remote.llm', 'remote.session']);
  assert.equal(h.registrations.length, 1);
  const { options } = h.registrations[0];
  assert.equal(options.name, 'plugins.bundle.config');
  assert.equal(options.key, 'dsh-image-edge-cap');
  assert.doesNotMatch(createClientPlugin.toString(), /settings\.section|provider-card|dsh-rpm|short-tool-ids/);
});

test('uses configForms with the include:dsh-image-edge-cap entry', async () => {
  const h = harness();
  const p = await loaded(h);
  assert.deepEqual(h.formsRequested, ['include:dsh-image-edge-cap']);
  assert.equal(nodes(p.render(), n => n.props?.['data-provider']).length, 2);
});

test('every provider starts with no limits, collapsed', async () => {
  const tree = (await loaded(harness())).render();
  assert.match(textOf(tree), /Providers \(0 limited\)/);
  for (const route of ['a-router', 'cf']) {
    const section = sectionOf(tree, route);
    assert.equal(toggleOf(section)['aria-expanded'], false);
    assert.match(textOf(section), /No limits/);
    assert.equal(nodes(section, n => n.type === 'table').length, 0);
  }
});

test('opening a provider shows All models first, then every catalog model, each with two inputs', async () => {
  const p = await loaded(harness());
  const section = open(p, 'a-router');
  const models = nodes(section, n => n.type === 'tr' && n.props['data-model']).map(n => n.props['data-model']);
  assert.deepEqual(models, ['*', 'cc/claude-a', 'cc/claude-b', 'cx/gpt-a']);
  const [edge, images] = inputsOf(rowOf(section, 'cc/claude-a'));
  assert.equal(edge.value, '');
  assert.equal(edge.placeholder, 'off');
  assert.equal(images.placeholder, 'off');
  assert.equal(buttonOf(section, 'Save').disabled, true, 'nothing to save yet');
});

test('max images on one model only: the Cloudflare case', async () => {
  const h = harness();
  const p = await loaded(h);
  type(p, 'cf', '@cf/deepseek-ai/deepseek-v4', 'images', '32');
  const section = await save(p, 'cf');
  assert.deepEqual(h.calls, [{ ops: [{ op: 'set', path: ['limits', 'cf'], value: { models: { '@cf/deepseek-ai/deepseek-v4': { maxImages: 32 } } } }], revision: 4 }]);
  assert.match(textOf(section), /1 model set individually/);
  assert.equal(inputsOf(rowOf(section, '@cf/deepseek-ai/deepseek-v4'))[1].value, '32');
  assert.equal(inputsOf(rowOf(section, '@cf/zai/glm-5.3'))[1].value, '');
  assert.match(textOf(p.render()), /Providers \(1 limited\)/);
});

test('All models values become the placeholder of empty model cells; 0 overrides them', async () => {
  const h = harness();
  const p = await loaded(h);
  type(p, 'a-router', '*', 'edge', '2000');
  type(p, 'a-router', 'cx/gpt-a', 'edge', '0');
  let section = open(p, 'a-router');
  assert.equal(inputsOf(rowOf(section, 'cc/claude-a'))[0].placeholder, 'all: 2000');
  section = await save(p, 'a-router');
  assert.deepEqual(h.calls[0].ops, [{ op: 'set', path: ['limits', 'a-router'], value: { models: {
    '*': { maxImageEdge: 2000 }, 'cx/gpt-a': { maxImageEdge: 0 },
  } } }]);
  assert.match(textOf(section), /all models ≤ 2000 px · 1 model set individually/);
});

test('0.1.x rules are shown converted, and saving converts and removes them', async () => {
  const value = { providers: { 'a-router': { mode: 'selected', models: ['cc/claude-a', 'cc/claude-b'], maxImageEdge: 1800 } } };
  const h = harness({ value });
  const p = await loaded(h);
  let section = sectionOf(p.render(), 'a-router');
  assert.equal(toggleOf(section)['aria-expanded'], true, 'limited providers start open');
  assert.equal(inputsOf(rowOf(section, 'cc/claude-a'))[0].value, '1800');
  assert.equal(inputsOf(rowOf(section, 'cx/gpt-a'))[0].value, '');
  assert.match(textOf(section), /version 0\.1 settings/);
  type(p, 'a-router', 'cc/claude-b', 'images', '20');
  section = await save(p, 'a-router');
  assert.deepEqual(h.calls[0].ops, [
    { op: 'set', path: ['limits', 'a-router'], value: { models: {
      'cc/claude-a': { maxImageEdge: 1800 }, 'cc/claude-b': { maxImageEdge: 1800, maxImages: 20 },
    } } },
    { op: 'unset', path: ['providers', 'a-router'] },
  ]);
  assert.doesNotMatch(textOf(section), /version 0\.1 settings/);
});

test('Clear all then Save removes the provider (and its 0.1.x rule)', async () => {
  const h = harness({ value: { limits: { cf: { models: { '*': { maxImages: 32 } } } }, providers: { cf: { mode: 'all', maxImageEdge: 2000 } } } });
  const p = await loaded(h);
  buttonOf(open(p, 'cf'), 'Clear all').onClick();
  const section = await save(p, 'cf');
  assert.deepEqual(h.calls[0].ops, [{ op: 'unset', path: ['limits', 'cf'] }, { op: 'unset', path: ['providers', 'cf'] }]);
  assert.match(textOf(section), /No limits/);
});

test('Discard restores the saved values without writing', async () => {
  const h = harness({ value: { limits: { cf: { models: { '*': { maxImages: 32 } } } } } });
  const p = await loaded(h);
  type(p, 'cf', '*', 'images', '5');
  buttonOf(open(p, 'cf'), 'Discard').onClick();
  assert.equal(inputsOf(rowOf(open(p, 'cf'), '*'))[1].value, '32');
  assert.equal(h.calls.length, 0);
});

test('invalid values are refused with a message and no write', async () => {
  for (const [field, value, pattern] of [['edge', '15', /Max edge/], ['edge', '16385', /Max edge/], ['edge', '1.5', /Max edge/],
    ['images', '-1', /Max images/], ['images', '100001', /Max images/], ['images', 'abc', /Max images/]]) {
    const h = harness();
    const p = await loaded(h);
    type(p, 'cf', '@cf/zai/glm-5.3', field, value);
    const section = await save(p, 'cf');
    assert.equal(h.calls.length, 0, `${field}=${value}`);
    assert.match(textOf(nodes(section, n => n.props?.role === 'alert')[0]), pattern);
  }
});

test('a limited model the catalog no longer lists stays visible so it can be cleared', async () => {
  const value = { limits: { cf: { models: { '@cf/retired': { maxImages: 10 } } } } };
  const section = open(await loaded(harness({ value })), 'cf');
  assert.ok(rowOf(section, '@cf/retired'));
  assert.match(textOf(section), /no longer listed/);
});

test('a provider with limits that no longer exists stays listed', async () => {
  const tree = (await loaded(harness({ value: { limits: { gone: { models: { '*': { maxImages: 3 } } } } } }))).render();
  assert.ok(sectionOf(tree, 'gone'));
  assert.match(textOf(sectionOf(tree, 'gone')), /no longer configured/);
});

test('model catalog failure: explains, offers Retry, the All models row still works', async () => {
  let fail = true;
  const h = harness({ remote: { modelCatalog: async () => (fail ? { ok: false, error: { code: 'x', message: 'SECRET' } } : { ok: true, value: CATALOG }) } });
  const p = await loaded(h);
  let tree = p.render();
  assert.match(textOf(tree), /Could not load the model list/);
  assert.doesNotMatch(textOf(tree), /SECRET/);
  const section = open(p, 'cf');
  assert.deepEqual(nodes(section, n => n.type === 'tr' && n.props['data-model']).map(n => n.props['data-model']), ['*']);
  fail = false;
  nodes(p.render(), n => n.type === 'button' && n.children.includes('Retry'))[0].props.onClick();
  await flush();
  tree = p.render();
  assert.equal(nodes(sectionOf(tree, 'cf'), n => n.type === 'tr' && n.props['data-model']).length, 3);
});

test('DSH 0.2.1 forms have no mode field and are writable', async () => {
  const h = harness({ form: { mode: undefined } });
  const p = await loaded(h);
  type(p, 'cf', '*', 'images', '32');
  await save(p, 'cf');
  assert.equal(h.calls.length, 1);
});

test('loading, unavailable, read-only and memory states cannot write', async () => {
  for (const state of [{ status: 'loading' }, { status: 'unavailable' }, { writable: false }, { mode: 'memory' }]) {
    const h = harness({ form: state });
    const p = await loaded(h);
    const section = open(p, 'cf');
    assert.ok(inputsOf(rowOf(section, '*')).every(input => input.disabled), JSON.stringify(state));
    assert.equal(buttonOf(section, 'Save').disabled, true);
  }
});

test('host plugin not running: explains why instead of failing silently', async () => {
  const h = harness();
  h.mirror.set({ view: { writable: true, namespaces: [] } });
  const tree = (await loaded(h)).render();
  assert.match(textOf(tree), /dsh-image-edge-cap host plugin is not running/);
});

test('failure shows a safe error only; a refused write that settles is detected', async () => {
  const h = harness({ mutateImpl: async () => { throw new Error('SECRET_CONFIGURATION_DETAILS'); } });
  const p = await loaded(h);
  type(p, 'cf', '*', 'images', '32');
  let section = await save(p, 'cf');
  assert.equal(nodes(section, n => n.props?.role === 'alert').length, 1);
  assert.doesNotMatch(textOf(p.render()), /SECRET_CONFIGURATION_DETAILS/);

  const quiet = harness({ mutateImpl: async () => false });
  const q = await loaded(quiet);
  type(q, 'cf', '*', 'images', '32');
  section = await save(q, 'cf');
  assert.equal(nodes(section, n => n.props?.role === 'alert').length, 1);
});

test('provider list failure offers a retry; empty list explains what to do', async () => {
  let fail = true;
  const h = harness({ remote: { listProviders: async () => (fail ? { ok: false, error: { message: 'x' } } : { ok: true, value: [] }) } });
  const p = await loaded(h);
  let tree = p.render();
  assert.match(textOf(tree), /Could not load the provider list/);
  fail = false;
  nodes(tree, n => n.type === 'button' && n.children.includes('Retry'))[0].props.onClick();
  await flush();
  tree = p.render();
  assert.match(textOf(tree), /No model providers are configured yet/);
});

test('provider changes pushed by the host refresh the list', async () => {
  let list = REGISTERED.slice(0, 1);
  const h = harness({ remote: { listProviders: async () => ({ ok: true, value: list }) } });
  const p = await loaded(h);
  assert.equal(nodes(p.render(), n => n.props?.['data-provider']).length, 1);
  list = REGISTERED;
  h.events.get('llm/adapters-updated')();
  await flush();
  assert.equal(nodes(p.render(), n => n.props?.['data-provider']).length, 2);
});

test('long model lists get a filter', async () => {
  const many = { ...CATALOG, groups: [{ id: 'cf', name: 'Cloudflare', models: Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, name: `Model ${i}` })) }] };
  const p = await loaded(harness({ remote: { modelCatalog: async () => ({ ok: true, value: many }) } }));
  let section = open(p, 'cf');
  const filter = nodes(section, n => n.type === 'input' && n.props.type === 'search')[0].props;
  filter.onChange({ currentTarget: { value: 'model 1' } });
  section = open(p, 'cf');
  assert.deepEqual(nodes(section, n => n.type === 'tr' && n.props['data-model']).map(n => n.props['data-model']), ['*', 'm1', 'm10', 'm11']);
});

test('pure helpers ignore malformed data', () => {
  const { buildProviders, storedModels, findEntryNamespace, draftToOps, legacyModels } = createClientPlugin(() => ({}));
  assert.equal(buildProviders({ registered: null, groups: null, value: null }).length, 0);
  const sections = buildProviders({
    registered: [{ id: 'cc', name: 'Router' }, { id: '' }, null, { id: 7 }],
    groups: [{ id: 'cc', models: [{ id: 'm1' }, null, { id: '' }, { id: '*' }] }, { id: 5 }],
    value: { limits: { weird: { models: { '*': { maxImages: 0 } } } }, providers: { bad: 'x' } },
  });
  assert.deepEqual(sections.map(s => s.route), ['cc']);
  assert.deepEqual(sections[0].models, [{ id: 'm1', name: 'm1' }]);
  assert.deepEqual(storedModels({ limits: { p: { models: { a: { maxImageEdge: 5, maxImages: 'x' }, b: { maxImages: 0 } } } } }, 'p'), { b: { maxImages: 0 } });
  assert.deepEqual(legacyModels({ mode: 'all' }), { '*': { maxImageEdge: 2000 } });
  assert.deepEqual(legacyModels({ mode: 'all', maxImageEdge: 0 }), {});
  assert.deepEqual(draftToOps('p', { '*': { edge: '0', images: '' } }, false), { ok: true, ops: [{ op: 'unset', path: ['limits', 'p'] }], expected: undefined });
  const ns = (...ids) => ids.map(id => ({ ns: id }));
  assert.equal(findEntryNamespace(ns('llm-deepseek', 'include:dsh-image-edge-cap')), 'include:dsh-image-edge-cap');
  assert.equal(findEntryNamespace(ns('group:x:dsh-image-edge-cap')), 'group:x:dsh-image-edge-cap');
  assert.equal(findEntryNamespace(null), undefined);
});

test('the generated bundle registers through the module loader and matches the source', async () => {
  const bundle = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  let registered;
  vm.runInNewContext(bundle, { window: { __ModuleLoader__: { load: entry => { registered = entry; } } } });
  assert.equal(registered.id, 'dsh-image-edge-cap');
  assert.equal(registered.factory.toString(), createClientPlugin.toString(), 'lib/client.js is stale; run npm run build');
});
