/**
 * Self-contained factory: the build embeds it without bundling another React.
 *
 * Registers this plugin's own page in the Plugins view (the plugin manager's
 * `plugins.bundle.config` seat, keyed by the package name). Every model
 * provider gets a table: an "All models" row and one row per model, each with
 * two limits:
 * - Max edge: the longest side, in pixels, of every image sent;
 * - Max images: how many of the newest distinct images each request keeps.
 * An empty model cell uses the "All models" value; 0 turns a limit off for
 * that model. Settings live in this plugin entry's volatile Config (`limits`),
 * edited through the `configForms` service.
 */
export function createClientPlugin(require) {
  const React = require('react');
  const { createElement: h, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } = React;
  const PACKAGE = 'dsh-image-edge-cap';
  const ENTRY_ID = 'dsh-image-edge-cap';
  const ALL = '*';
  const DEFAULT_EDGE = 2000;
  const MIN_EDGE = 16;
  const MAX_EDGE = 16384;
  const MAX_COUNT = 100000;
  const FILTER_THRESHOLD = 8;
  const inject = ['slots', 'remote', 'remote.llm', 'remote.session'];
  const SAVE_ERROR = 'Could not save these limits. They may have changed elsewhere. Review the current values and try again.';

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function text(value, fallback) {
    return typeof value === 'string' && value.trim() !== '' ? value : fallback;
  }

  /** Settings namespace of this plugin's host entry among the served ones. */
  function findEntryNamespace(namespaces) {
    const ids = (Array.isArray(namespaces) ? namespaces : []).map(view => view?.ns).filter(id => typeof id === 'string');
    return ids.find(id => id === `include:${ENTRY_ID}`)
      ?? ids.find(id => id === ENTRY_ID)
      ?? ids.find(id => id.endsWith(`:${ENTRY_ID}`));
  }

  /** A stored edge (16–16384, or 0 = off), else undefined. */
  function storedEdge(value) {
    return value === 0 || (Number.isInteger(value) && value >= MIN_EDGE && value <= MAX_EDGE) ? value : undefined;
  }

  /** A stored image count (0 = off, or 1–100000), else undefined. */
  function storedCount(value) {
    return Number.isInteger(value) && value >= 0 && value <= MAX_COUNT ? value : undefined;
  }

  /** Convert one 0.1.x rule (`providers` field) to the per-model form. */
  function legacyModels(rule) {
    if (!isRecord(rule)) return {};
    const edge = storedEdge(rule.maxImageEdge ?? DEFAULT_EDGE);
    if (edge === undefined || edge === 0) return {};
    if (rule.mode === 'all') return { [ALL]: { maxImageEdge: edge } };
    if (rule.mode !== 'selected' || !Array.isArray(rule.models)) return {};
    const out = {};
    for (const id of rule.models) if (typeof id === 'string' && id !== '' && id !== ALL) out[id] = { maxImageEdge: edge };
    return out;
  }

  /**
   * The provider's limits as `{ [model | '*']: { maxImageEdge?, maxImages? } }`,
   * from `limits` when present, else migrated from the 0.1.x `providers` rule.
   */
  function storedModels(value, route) {
    const limits = isRecord(value?.limits) ? value.limits : {};
    if (Object.hasOwn(limits, route) && isRecord(limits[route])) {
      const models = isRecord(limits[route].models) ? limits[route].models : {};
      const out = {};
      for (const [id, entry] of Object.entries(models)) {
        if (!isRecord(entry)) continue;
        const edge = storedEdge(entry.maxImageEdge);
        const count = storedCount(entry.maxImages);
        if (edge === undefined && count === undefined) continue;
        out[id] = { ...edge === undefined ? {} : { maxImageEdge: edge }, ...count === undefined ? {} : { maxImages: count } };
      }
      return out;
    }
    const legacy = isRecord(value?.providers) ? value.providers : {};
    return Object.hasOwn(legacy, route) ? legacyModels(legacy[route]) : {};
  }

  function hasLegacy(value, route) {
    return isRecord(value?.providers) && Object.hasOwn(value.providers, route);
  }

  /** Whether a provider's stored limits do anything (a positive value somewhere). */
  function isActive(models) {
    return Object.values(models).some(entry => (entry.maxImageEdge ?? 0) > 0 || (entry.maxImages ?? 0) > 0);
  }

  /**
   * Join the registered providers, the model catalog and the stored limits
   * into provider sections. Pure, so tests can call it directly.
   * @param registered - `remote.llm.listProviders()` value.
   * @param groups - `remote.session.modelCatalog()` groups (`{ id, name, models }`).
   * @param value - this entry's settings value (`{ limits, providers }`).
   */
  function buildProviders({ registered = [], groups = [], value = {} }) {
    const catalog = new Map();
    for (const group of Array.isArray(groups) ? groups : []) {
      if (!isRecord(group) || typeof group.id !== 'string' || !Array.isArray(group.models)) continue;
      catalog.set(group.id, group.models
        .filter(model => isRecord(model) && typeof model.id === 'string' && model.id !== '' && model.id !== ALL)
        .map(model => ({ id: model.id, name: text(model.name, model.id) })));
    }
    const sections = new Map();
    for (const provider of Array.isArray(registered) ? registered : []) {
      if (!isRecord(provider) || typeof provider.id !== 'string' || provider.id === '') continue;
      sections.set(provider.id, { route: provider.id, name: text(provider.name, provider.id), active: true });
    }
    // A provider with stored limits that no longer exists stays visible so they can be cleared.
    const routes = new Set([
      ...Object.keys(isRecord(value?.limits) ? value.limits : {}),
      ...Object.keys(isRecord(value?.providers) ? value.providers : {}),
    ]);
    for (const route of routes) {
      if (sections.has(route) || !isActive(storedModels(value, route))) continue;
      sections.set(route, { route, name: route, active: false });
    }
    return [...sections.values()]
      .map(section => {
        const stored = storedModels(value, section.route);
        const known = catalog.get(section.route) ?? [];
        const ids = new Set(known.map(model => model.id));
        // Limited models the catalog no longer lists stay visible so they can be cleared.
        const stale = Object.keys(stored).filter(id => id !== ALL && !ids.has(id)).map(id => ({ id, name: id, stale: true }));
        return { ...section, stored, legacy: hasLegacy(value, section.route), models: [...known, ...stale] };
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }

  /** Editable text for every row of a provider: `{ [key]: { edge, images } }`. */
  function draftFrom(stored) {
    const out = {};
    for (const [id, entry] of Object.entries(stored)) {
      out[id] = {
        edge: entry.maxImageEdge === undefined ? '' : String(entry.maxImageEdge),
        images: entry.maxImages === undefined ? '' : String(entry.maxImages),
      };
    }
    return out;
  }

  function parseField(raw, kind) {
    const trimmed = String(raw ?? '').trim();
    if (trimmed === '') return { ok: true, value: undefined };
    const n = Number(trimmed);
    if (kind === 'edge') {
      if (!Number.isInteger(n) || (n !== 0 && (n < MIN_EDGE || n > MAX_EDGE))) {
        return { ok: false, error: `Max edge must be 0 (off) or a whole number from ${MIN_EDGE} to ${MAX_EDGE}.` };
      }
    } else if (!Number.isInteger(n) || n < 0 || n > MAX_COUNT) {
      return { ok: false, error: `Max images must be 0 (off) or a whole number up to ${MAX_COUNT}.` };
    }
    return { ok: true, value: n };
  }

  /**
   * Validate a provider draft and turn it into settings ops. Saving always
   * writes the 0.2 form (`limits`) and removes a 0.1.x `providers` rule.
   */
  function draftToOps(route, draft, legacy) {
    const models = {};
    for (const key of Object.keys(draft).sort()) {
      const edge = parseField(draft[key].edge, 'edge');
      if (!edge.ok) return { ok: false, error: edge.error };
      const images = parseField(draft[key].images, 'images');
      if (!images.ok) return { ok: false, error: images.error };
      // "All models" has nothing to override, so 0 there is the same as empty.
      const e = key === ALL && edge.value === 0 ? undefined : edge.value;
      const c = key === ALL && images.value === 0 ? undefined : images.value;
      if (e === undefined && c === undefined) continue;
      models[key] = { ...e === undefined ? {} : { maxImageEdge: e }, ...c === undefined ? {} : { maxImages: c } };
    }
    const ops = [];
    const keep = Object.keys(models).length > 0;
    ops.push(keep ? { op: 'set', path: ['limits', route], value: { models } } : { op: 'unset', path: ['limits', route] });
    if (legacy) ops.push({ op: 'unset', path: ['providers', route] });
    return { ok: true, ops, expected: keep ? models : undefined };
  }

  function sameModels(a, b) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    return keys.every(key => a[key]?.maxImageEdge === b[key]?.maxImageEdge && a[key]?.maxImages === b[key]?.maxImages);
  }

  /** Whether the stored value now holds exactly what a save wrote. */
  function confirmed(value, route, expected) {
    const limits = isRecord(value?.limits) ? value.limits : {};
    const legacyGone = !hasLegacy(value, route);
    if (expected === undefined) return !Object.hasOwn(limits, route) && legacyGone;
    return legacyGone && sameModels(storedModels(value, route), expected);
  }

  /** One-line description of a provider's stored limits. */
  function summary(section) {
    const all = section.stored[ALL] ?? {};
    const parts = [];
    if ((all.maxImageEdge ?? 0) > 0) parts.push(`all models ≤ ${all.maxImageEdge} px`);
    if ((all.maxImages ?? 0) > 0) parts.push(`all models ≤ ${all.maxImages} images`);
    const own = Object.keys(section.stored).filter(id => id !== ALL).length;
    if (own > 0) parts.push(`${own} model${own === 1 ? '' : 's'} set individually`);
    return parts.length === 0 ? 'No limits' : parts.join(' · ');
  }

  const styles = {
    page: { display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0, fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-primary)' },
    head: { display: 'flex', flexDirection: 'column', gap: '4px' },
    title: { margin: 0, fontSize: '14px', fontWeight: 500, lineHeight: '20px' },
    lead: { margin: 0, color: 'var(--dsw-alias-label-secondary)' },
    legend: {
      display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 12px', margin: 0, padding: '10px 12px',
      borderRadius: 'var(--dsw-radius-md, 8px)', background: 'var(--dsw-alias-bg-layer-1)',
      border: '.5px solid var(--dsw-alias-border-l3)', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)',
    },
    legendTerm: { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 },
    status: { margin: 0, color: 'var(--dsw-alias-label-tertiary)' },
    error: { margin: 0, color: 'var(--dsw-alias-state-error-primary)', overflowWrap: 'anywhere' },
    list: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column' },
    section: { borderBottom: '.5px solid var(--dsw-alias-border-l2)' },
    toggle: {
      display: 'flex', alignItems: 'center', gap: '10px', width: '100%', padding: '12px 2px', border: 0, background: 'transparent',
      color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer',
    },
    chevron: { flex: 'none', width: '16px', color: 'var(--dsw-alias-label-tertiary)', transition: 'transform .16s' },
    toggleMain: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 },
    toggleName: { fontSize: '13.5px', fontWeight: 500, overflowWrap: 'anywhere' },
    toggleMeta: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)', overflowWrap: 'anywhere' },
    badge: {
      flex: 'none', padding: '0 8px', borderRadius: '999px', fontSize: '11px', lineHeight: '18px',
      background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)', color: 'var(--dsw-alias-state-business-primary)',
    },
    body: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '0 2px 16px 28px', minWidth: 0 },
    filter: {
      width: '220px', maxWidth: '100%', height: '28px', padding: '0 10px', boxSizing: 'border-box', borderRadius: 'var(--dsw-radius-md, 8px)',
      border: '.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)', color: 'inherit', font: 'inherit', fontSize: '12.5px',
    },
    tableWrap: { overflowX: 'auto', minWidth: 0 },
    table: { width: '100%', borderCollapse: 'collapse', fontSize: '13px' },
    th: {
      textAlign: 'left', fontWeight: 400, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)',
      padding: '0 8px 6px 0', borderBottom: '.5px solid var(--dsw-alias-border-l2)', whiteSpace: 'nowrap',
    },
    td: { padding: '6px 8px 6px 0', borderBottom: '.5px solid var(--dsw-alias-border-l1)', verticalAlign: 'middle' },
    modelName: { overflowWrap: 'anywhere' },
    modelId: { display: 'block', fontSize: '11.5px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)', fontFamily: 'var(--dsw-font-mono, ui-monospace, monospace)', overflowWrap: 'anywhere' },
    allRow: { background: 'var(--dsw-alias-bg-layer-1)' },
    input: {
      width: '112px', height: '28px', padding: '0 8px', boxSizing: 'border-box', borderRadius: 'var(--dsw-radius-sm, 6px)',
      border: '.5px solid var(--dsw-alias-border-l4)', background: 'var(--dsw-alias-bg-layer-3)', color: 'inherit', font: 'inherit',
      fontVariantNumeric: 'tabular-nums',
    },
    actions: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
    button: {
      height: '28px', padding: '0 12px', borderRadius: 'var(--dsw-radius-md, 8px)', border: '.5px solid var(--dsw-alias-border-l4)',
      background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '12.5px', cursor: 'pointer',
    },
    primary: {
      border: '.5px solid transparent', background: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-state-business-primary))',
      color: 'var(--dsw-alias-label-primary-foreground, #fff)',
    },
    disabled: { opacity: 0.45, cursor: 'default' },
    note: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
  };

  const emptyMirror = { view: undefined };
  const unavailableSnapshot = { status: 'unavailable', value: undefined, revision: undefined, writable: false, mode: 'host' };
  const noForm = { getSnapshot: () => unavailableSnapshot, subscribe: () => () => {}, mutate: async () => false };

  function useStore(store, fallback) {
    const subscribe = useCallback(listener => (store ? store.subscribe(listener) : () => {}), [store]);
    const getSnapshot = useCallback(() => (store ? store.getSnapshot() : fallback), [store, fallback]);
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  }

  function buttonStyle(primary, disabled) {
    return { ...styles.button, ...primary ? styles.primary : {}, ...disabled ? styles.disabled : {} };
  }

  function LimitInput({ label, value, placeholder, disabled, onChange, min, max }) {
    return h('input', {
      type: 'number', min, max, step: 1, inputMode: 'numeric', value, placeholder, disabled,
      'aria-label': label, style: styles.input,
      onChange: event => onChange(event.currentTarget.value),
    });
  }

  function ModelRow({ id, name, stale, cell, all, disabled, onEdit }) {
    const isAll = id === ALL;
    // Placeholder of an empty model cell: the All models value it inherits.
    const inherit = raw => {
      const n = Number(String(raw ?? '').trim());
      return String(raw ?? '').trim() !== '' && Number.isInteger(n) && n > 0 ? `all: ${n}` : 'off';
    };
    return h('tr', { style: isAll ? styles.allRow : undefined, 'data-model': id },
      h('td', { style: styles.td },
        h('span', { style: { ...styles.modelName, fontWeight: isAll ? 500 : 400 } },
          isAll ? 'All models' : stale ? `${name} (no longer listed)` : name),
        !isAll && name !== id ? h('span', { style: styles.modelId }, id) : null),
      h('td', { style: styles.td },
        h(LimitInput, {
          label: `Max edge in pixels for ${isAll ? 'all models' : id}`, value: cell.edge, disabled, min: 0, max: MAX_EDGE,
          placeholder: isAll ? 'off' : inherit(all.edge),
          onChange: next => onEdit(id, { edge: next }),
        })),
      h('td', { style: styles.td },
        h(LimitInput, {
          label: `Max images per request for ${isAll ? 'all models' : id}`, value: cell.images, disabled, min: 0, max: MAX_COUNT,
          placeholder: isAll ? 'off' : inherit(all.images),
          onChange: next => onEdit(id, { images: next }),
        })));
  }

  function ProviderSection({ section, revision, disabled, catalogStatus, onSave }) {
    const bodyId = useId();
    const [open, setOpen] = useState(() => isActive(section.stored));
    const [draft, setDraft] = useState(() => draftFrom(section.stored));
    const [dirty, setDirty] = useState(false);
    const [filter, setFilter] = useState('');
    const [error, setError] = useState('');
    // Follow every committed change (this save, another tab, a reload).
    useEffect(() => {
      setDraft(draftFrom(section.stored));
      setDirty(false);
      setError('');
    }, [revision, section.route]);
    const current = dirty ? draft : draftFrom(section.stored);
    const cellOf = id => current[id] ?? { edge: '', images: '' };
    const edit = (id, patch) => {
      setDraft({ ...current, [id]: { ...cellOf(id), ...patch } });
      setDirty(true);
      setError('');
    };
    const needle = filter.trim().toLowerCase();
    const models = needle === ''
      ? section.models
      : section.models.filter(model => model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle));
    const active = isActive(section.stored);
    const save = async () => {
      const result = await onSave(section, current);
      if (result !== true) setError(result);
    };
    const meta = [section.route, section.active ? null : 'no longer configured', summary(section)].filter(Boolean).join(' · ');
    return h('li', { style: styles.section, 'data-provider': section.route },
      h('button', {
        type: 'button', style: styles.toggle, 'aria-expanded': open, 'aria-controls': bodyId,
        onClick: () => setOpen(!open),
      },
        h('span', { 'aria-hidden': 'true', style: { ...styles.chevron, transform: open ? 'rotate(90deg)' : 'none' } }, '›'),
        h('span', { style: styles.toggleMain },
          h('span', { style: styles.toggleName }, section.name),
          h('span', { style: styles.toggleMeta }, meta)),
        active ? h('span', { style: styles.badge }, 'Limited') : null),
      open ? h('div', { id: bodyId, style: styles.body },
        section.models.length > FILTER_THRESHOLD ? h('input', {
          type: 'search', value: filter, placeholder: 'Filter models', 'aria-label': `Filter ${section.name} models`,
          style: styles.filter, onChange: event => setFilter(event.currentTarget.value),
        }) : null,
        h('div', { style: styles.tableWrap },
          h('table', { style: styles.table },
            h('thead', null, h('tr', null,
              h('th', { style: styles.th, scope: 'col' }, 'Model'),
              h('th', { style: styles.th, scope: 'col' }, 'Max edge (px)'),
              h('th', { style: styles.th, scope: 'col' }, 'Max images'))),
            h('tbody', null,
              h(ModelRow, { key: ALL, id: ALL, cell: cellOf(ALL), all: cellOf(ALL), disabled, onEdit: edit }),
              models.map(model => h(ModelRow, {
                key: model.id, id: model.id, name: model.name, stale: model.stale === true,
                cell: cellOf(model.id), all: cellOf(ALL), disabled, onEdit: edit,
              }))))),
        section.models.length === 0
          ? h('p', { style: styles.note }, catalogStatus === 'loading' ? 'Loading models…'
            : catalogStatus === 'error' ? 'Could not load this provider’s models; the All models row still works.'
              : 'This provider lists no models; the All models row applies to every model it serves.')
          : null,
        needle !== '' && models.length === 0 ? h('p', { style: styles.note }, 'No models match the filter.') : null,
        section.legacy ? h('p', { style: styles.note }, 'These limits come from version 0.1 settings. Saving converts them.') : null,
        error !== '' ? h('p', { role: 'alert', style: styles.error }, error) : null,
        h('div', { style: styles.actions },
          h('button', {
            type: 'button', disabled: disabled || !dirty, style: buttonStyle(true, disabled || !dirty),
            onClick: () => { void save(); },
          }, 'Save'),
          h('button', {
            type: 'button', disabled: disabled || !dirty, style: buttonStyle(false, disabled || !dirty),
            onClick: () => { setDraft(draftFrom(section.stored)); setDirty(false); setError(''); },
          }, 'Discard'),
          h('button', {
            type: 'button', disabled: disabled || (!active && !section.legacy && !dirty), style: buttonStyle(false, disabled || (!active && !section.legacy && !dirty)),
            onClick: () => { setDraft({}); setDirty(true); setError(''); },
          }, 'Clear all'))) : null);
  }

  function ImageLimitsPage({ source }) {
    const mirrorSnapshot = useStore(source.describe, emptyMirror);
    const namespaces = mirrorSnapshot?.view?.namespaces ?? [];
    const form = source.formFor(namespaces);
    const snapshot = useStore(form ?? noForm, unavailableSnapshot);
    const [directory, setDirectory] = useState({ status: 'loading', registered: [], error: '' });
    const [catalog, setCatalog] = useState({ status: 'loading', groups: [] });
    const [pending, setPending] = useState('');
    const busy = useRef(false);
    const mounted = useRef(true);
    const generation = useRef(0);

    const load = useCallback(async () => {
      const current = ++generation.current;
      const settle = fn => { if (mounted.current && current === generation.current) fn(); };
      const providers = (async () => {
        try {
          const registered = await source.listProviders();
          if (!registered?.ok) throw new Error('list failed');
          settle(() => setDirectory({ status: 'ready', registered: Array.isArray(registered.value) ? registered.value : [], error: '' }));
        } catch {
          settle(() => setDirectory(previous => ({ ...previous, status: 'error', error: 'Could not load the provider list.' })));
        }
      })();
      const models = (async () => {
        try {
          const response = await source.modelCatalog();
          if (!response?.ok) throw new Error('catalog failed');
          settle(() => setCatalog({ status: 'ready', groups: Array.isArray(response.value?.groups) ? response.value.groups : [] }));
        } catch {
          settle(() => setCatalog(previous => ({ ...previous, status: 'error' })));
        }
      })();
      await Promise.all([providers, models]);
    }, [source]);

    useEffect(() => {
      mounted.current = true;
      try { void source.describe?.ensure?.(); } catch { /* the mirror reports its own failure */ }
      void load();
      const off = source.onInvalidate(() => { void load(); });
      return () => { mounted.current = false; off(); };
    }, [source, load]);

    const value = isRecord(snapshot.value) ? snapshot.value : {};
    const sections = useMemo(
      () => buildProviders({ registered: directory.registered, groups: catalog.groups, value }),
      [directory.registered, catalog.groups, snapshot.value],
    );
    // DSH 0.2.0 reports `mode: 'host' | 'memory'`; 0.2.1 dropped the field and
    // always writes to the Host. Only an explicit in-memory form is refused.
    const writable = snapshot.status === 'ready' && snapshot.writable === true && (snapshot.mode === undefined || snapshot.mode === 'host');

    /** @returns true on success, else an error message for the section. */
    async function save(section, draft) {
      if (!writable || busy.current || form === undefined) return SAVE_ERROR;
      const planned = draftToOps(section.route, draft, section.legacy);
      if (!planned.ok) return planned.error;
      busy.current = true;
      setPending(section.route);
      try {
        // Fence the rendered revision, then confirm the stored value: a
        // refused write can settle without throwing.
        await form.mutate(planned.ops, snapshot.revision);
        const settled = form.getSnapshot();
        if (settled.status !== 'ready' || !confirmed(settled.value, section.route, planned.expected)) {
          throw new Error('Limits were not confirmed');
        }
        return true;
      } catch {
        // Never render raw transport errors: they can carry configuration details.
        return SAVE_ERROR;
      } finally {
        busy.current = false;
        if (mounted.current) setPending('');
      }
    }

    let status = null;
    if (mirrorSnapshot?.view === undefined && form === undefined) status = 'Loading settings…';
    else if (form === undefined || snapshot.status === 'unavailable') {
      status = 'The dsh-image-edge-cap host plugin is not running, so these limits cannot be changed. Check the dsh startup output: the plugin refuses to load on an unsupported DSH version.';
    } else if (snapshot.status === 'loading') status = 'Loading settings…';
    else if (!writable) status = 'These settings are read-only in this browser.';

    const limited = sections.filter(section => isActive(section.stored)).length;
    return h('section', { style: styles.page, 'data-dsh-image-edge-cap': '' },
      h('div', { style: styles.head },
        h('h4', { style: styles.title }, 'Image limits'),
        h('p', { style: styles.lead },
          'Limits the images sent to chosen providers or models. Only the request copy changes: stored attachments and session history stay as they are, and the next request already uses the new limits.')),
      h('dl', { style: styles.legend },
        h('dt', { style: styles.legendTerm }, 'Max edge'),
        h('dd', { style: { margin: 0 } }, 'Shrinks each image so its longest side is at most this many pixels, keeping the aspect ratio. Anthropic rejects images over 2000 px in requests with more than 20 images.'),
        h('dt', { style: styles.legendTerm }, 'Max images'),
        h('dd', { style: { margin: 0 } }, 'Keeps only the newest N distinct images in each request; older ones are sent as a short text note. Cloudflare Workers AI, for example, rejects more than 32.'),
        h('dt', { style: styles.legendTerm }, 'Empty / 0'),
        h('dd', { style: { margin: 0 } }, 'An empty model cell uses the All models value. 0 turns that limit off for the model.')),
      status === null ? null : h('p', { role: 'status', style: styles.status }, status),
      directory.status === 'loading' && sections.length === 0 ? h('p', { role: 'status', style: styles.status }, 'Loading providers…') : null,
      directory.status === 'error' || catalog.status === 'error'
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          h('p', { role: 'alert', style: styles.error },
            directory.status === 'error' ? directory.error : 'Could not load the model list. Per-model rows are unavailable until it loads.'),
          h('button', { type: 'button', style: styles.button, onClick: () => { void load(); } }, 'Retry'))
        : null,
      directory.status === 'ready' && sections.length === 0
        ? h('p', { style: styles.status }, 'No model providers are configured yet. Add one in Settings → Models.')
        : null,
      sections.length > 0
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('p', { style: styles.status }, `Providers (${limited} limited)`),
          h('ul', { style: styles.list, 'aria-label': 'Providers' },
            sections.map(section => h(ProviderSection, {
              key: section.route, section,
              revision: snapshot.revision,
              disabled: !writable || pending !== '',
              catalogStatus: catalog.status,
              onSave: save,
            }))))
        : null,
      pending !== '' ? h('p', { role: 'status', style: styles.status }, 'Saving…') : null);
  }

  function apply(ctx) {
    const remote = {
      listProviders: () => ctx.remote.llm.listProviders(),
      modelCatalog: () => ctx.remote.session.modelCatalog(),
      onInvalidate(listener) {
        if (typeof ctx.remote.$on !== 'function') return () => {};
        const offs = ['llm/adapters-updated', 'settings/document-updated'].map(event => {
          try { return ctx.remote.$on(event, listener); } catch { return undefined; }
        }).filter(off => typeof off === 'function');
        return () => { for (const off of offs) off(); };
      },
    };
    ctx.inject(['configForms'], child => {
      const forms = child.configForms;
      let cached;
      const source = {
        ...remote,
        describe: forms.describe(),
        formFor(namespaces) {
          const ns = findEntryNamespace(namespaces);
          if (ns === undefined) return undefined;
          if (cached?.ns !== ns) cached = { ns, form: forms.get(ns) };
          return cached.form;
        },
      };
      // This plugin's own page in the Plugins view, keyed by the package name.
      child.slots.inject('plugins.bundle.config', () => child.slots.register({
        name: 'plugins.bundle.config',
        key: PACKAGE,
        inject: () => ({ source }),
      }, ImageLimitsPage));
    });
  }

  return {
    inject, apply, findEntryNamespace, buildProviders, storedModels, draftFrom, draftToOps, confirmed, summary, legacyModels,
  };
}
