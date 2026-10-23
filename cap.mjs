/**
 * Pure policy helpers for dsh-image-edge-cap. No DSH imports, so unit tests
 * run under plain `node --test`.
 */

export const DEFAULT_MAX_IMAGE_EDGE = 2000;
export const MIN_IMAGE_EDGE = 16;
export const MAX_IMAGE_EDGE = 16384;
export const MAX_IMAGES_LIMIT = 100000;
/** Model key that holds a provider's "all models" limits. */
export const ALL_MODELS = '*';
export const MODES = Object.freeze(['off', 'all', 'selected']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A usable edge limit, or undefined. */
export function validEdge(value) {
  return Number.isInteger(value) && value >= MIN_IMAGE_EDGE && value <= MAX_IMAGE_EDGE ? value : undefined;
}

/** A usable image-count limit (at least 1), or undefined. */
export function validCount(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_IMAGES_LIMIT ? value : undefined;
}

/**
 * The long-edge cap of a 0.1.x rule (`providers` field) for one route, or
 * undefined. A rule is `{ mode: 'off' | 'all' | 'selected', models, maxImageEdge }`.
 */
export function capFor(rules, provider, model) {
  if (!isRecord(rules) || typeof provider !== 'string' || !Object.hasOwn(rules, provider)) return undefined;
  const rule = rules[provider];
  if (!isRecord(rule)) return undefined;
  const edge = validEdge(rule.maxImageEdge ?? DEFAULT_MAX_IMAGE_EDGE);
  if (edge === undefined) return undefined;
  if (rule.mode === 'all') return edge;
  if (rule.mode === 'selected') {
    return typeof model === 'string' && Array.isArray(rule.models) && rule.models.includes(model) ? edge : undefined;
  }
  return undefined;
}

/**
 * Convert one 0.1.x provider rule into the 0.2 per-model form. Off or empty
 * rules become undefined.
 * @returns {{ models: Record<string, { maxImageEdge?: number, maxImages?: number }> } | undefined}
 */
export function migrateLegacyRule(rule) {
  if (!isRecord(rule)) return undefined;
  const edge = validEdge(rule.maxImageEdge ?? DEFAULT_MAX_IMAGE_EDGE);
  if (edge === undefined) return undefined;
  if (rule.mode === 'all') return { models: { [ALL_MODELS]: { maxImageEdge: edge } } };
  if (rule.mode === 'selected' && Array.isArray(rule.models)) {
    const models = {};
    for (const id of rule.models) if (typeof id === 'string' && id !== '' && id !== ALL_MODELS) models[id] = { maxImageEdge: edge };
    return Object.keys(models).length > 0 ? { models } : undefined;
  }
  return undefined;
}

/**
 * The provider's rule in 0.2 form: the `limits` entry when present, else the
 * migrated 0.1.x `providers` entry.
 */
export function providerRule(limits, legacy, provider) {
  if (typeof provider !== 'string') return undefined;
  if (isRecord(limits) && Object.hasOwn(limits, provider) && isRecord(limits[provider])) {
    const models = limits[provider].models;
    return { models: isRecord(models) ? models : {} };
  }
  if (isRecord(legacy) && Object.hasOwn(legacy, provider)) return migrateLegacyRule(legacy[provider]);
  return undefined;
}

/**
 * Effective limits for one request route. For each field, the model's own
 * entry wins (0 there means "off for this model"), then the provider's
 * all-models entry; absent or 0 means off.
 * @returns {{ maxImageEdge?: number, maxImages?: number } | undefined} undefined when nothing applies.
 */
export function resolveLimits(limits, legacy, provider, model) {
  const rule = providerRule(limits, legacy, provider);
  if (rule === undefined) return undefined;
  const own = typeof model === 'string' && model !== ALL_MODELS && Object.hasOwn(rule.models, model) && isRecord(rule.models[model])
    ? rule.models[model] : {};
  const all = Object.hasOwn(rule.models, ALL_MODELS) && isRecord(rule.models[ALL_MODELS]) ? rule.models[ALL_MODELS] : {};
  const pick = field => (own[field] !== undefined ? own[field] : all[field]);
  const maxImageEdge = validEdge(pick('maxImageEdge'));
  const maxImages = validCount(pick('maxImages'));
  if (maxImageEdge === undefined && maxImages === undefined) return undefined;
  return {
    ...maxImageEdge === undefined ? {} : { maxImageEdge },
    ...maxImages === undefined ? {} : { maxImages },
  };
}

/**
 * Aspect-preserving integer size with an exact long edge. The short edge is
 * rounded the way sharp derives it when resizing by the long edge alone, which
 * is how dsh-attachment-local resizes (and what its cache check compares).
 */
export function longEdgeDimensions(width, height, longEdge) {
  if (longEdge >= Math.max(width, height)) return { width, height };
  return width >= height
    ? { width: longEdge, height: Math.max(1, Math.round(longEdge * height / width)) }
    : { width: Math.max(1, Math.round(longEdge * width / height)), height: longEdge };
}

/**
 * Shrink a request-image target so neither side exceeds `cap`. Returns the
 * original target object (same identity) when nothing changes, so a disabled
 * or non-binding cap keeps the store's variant id byte-identical.
 * @param ref - the attachment reference (source `width`/`height`).
 * @param target - `{ width, height, maxBytes }` chosen by the adapter.
 */
export function capTarget(ref, target, cap) {
  if (cap === undefined || !isRecord(target)) return target;
  const { width, height } = target;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return target;
  if (Math.max(width, height) <= cap) return target;
  // Derive from the source size so rounding matches the store's resize.
  const sourceW = Number.isInteger(ref?.width) && ref.width > 0 ? ref.width : width;
  const sourceH = Number.isInteger(ref?.height) && ref.height > 0 ? ref.height : height;
  const next = longEdgeDimensions(sourceW, sourceH, cap);
  return {
    ...target,
    width: Math.min(width, next.width),
    height: Math.min(height, next.height),
  };
}

function imageId(block) {
  const id = block?.attachment?.attachmentId;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

function freezeDeep(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeDeep(child);
  }
  return value;
}

/**
 * Keep only the newest `maxImages` distinct images in a request history.
 *
 * Images are counted by attachment: the same image sent twice counts once
 * (Cloudflare Workers AI's "max 32" counts distinct images). "Newest" is the
 * latest occurrence of each image. Every occurrence of an image that does not
 * fit is marked `offloaded: true`, which DSH's adapters already send as a
 * short text placeholder ("image omitted to fit request image limits…").
 * Images DSH already offloaded are not counted. Messages are never mutated;
 * when nothing needs to change the same array is returned.
 *
 * @param messages - request history (DSH model messages).
 * @param maxImages - images to keep (a positive integer).
 * @returns {{ messages: unknown[], total: number, kept: number }}
 */
export function limitImages(messages, maxImages) {
  if (!Array.isArray(messages) || validCount(maxImages) === undefined) {
    return { messages, total: 0, kept: 0 };
  }
  // Latest position of every retained image, oldest first.
  const lastSeen = new Map();
  let position = 0;
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type !== 'image' || block.offloaded === true) continue;
      const id = imageId(block);
      if (id === undefined) continue;
      lastSeen.set(id, position);
      position += 1;
    }
  }
  const total = lastSeen.size;
  if (total <= maxImages) return { messages, total, kept: total };
  const keep = new Set([...lastSeen.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxImages).map(([id]) => id));
  const frozen = Object.isFrozen(messages);
  const next = messages.map(message => {
    if (!Array.isArray(message?.content)) return message;
    let content;
    for (const [index, block] of message.content.entries()) {
      const drop = block?.type === 'image' && block.offloaded !== true && imageId(block) !== undefined && !keep.has(imageId(block));
      if (drop) {
        content ??= message.content.slice(0, index);
        content.push({ ...block, offloaded: true });
      } else {
        content?.push(block);
      }
    }
    if (content === undefined) return message;
    const replaced = { ...message, content };
    return Object.isFrozen(message) ? freezeDeep(replaced) : replaced;
  });
  return { messages: frozen ? Object.freeze(next) : next, total, kept: maxImages };
}
