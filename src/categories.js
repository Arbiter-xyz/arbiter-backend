import { config } from './config.js';
import { store } from './store.js';

/**
 * Configurable category taxonomy management. When configured, dispatch.js's
 * normalizeCategory validates worker-declared and payer-submitted categories
 * against this list. When empty, falls back to free-text validation (trim +
 * lowercase only), so existing deployments without an admin-managed list
 * continue to work unchanged.
 *
 * Storage: durable, no TTL (same choice as reputation/payer indexes).
 */

const CATEGORY_INDEX_KEY = 'known-categories';

/**
 * Get all configured categories. Returns an empty array if none are set.
 */
export async function getCategories(readStore = store) {
  return (await readStore.get(CATEGORY_INDEX_KEY)) || [];
}

/**
 * Check if a category is valid. If taxonomy is configured, validates against
 * it; otherwise any non-empty string is valid (backward compatible).
 */
export async function isValidCategory(category, readStore = store) {
  if (!category || String(category).trim() === '') return false;
  const categories = await getCategories(readStore);
  if (categories.length === 0) return true; // empty taxonomy = all strings allowed
  const normalized = String(category).trim().toLowerCase();
  return categories.includes(normalized);
}


export const MAX_CATEGORIES = 256;
let pending = Promise.resolve();

async function mutate(category, add) {
  const name = String(category).trim().toLowerCase();
  if (!name || (add && name.length > config.maxCategoryLength)) {
    throw new Error('invalid category length');
  }
  const client = store.getClient?.();
  if (client) {
    // Keep the existing JSON array format so old deployments need no migration.
    const status = await client.eval(`
      local list = cjson.decode(redis.call('GET', KEYS[1]) or '[]')
      local index
      for i, value in ipairs(list) do
        if value == ARGV[1] then index = i; break end
      end
      if ARGV[2] == 'add' then
        if index then return 409 end
        if #list >= tonumber(ARGV[3]) then return 400 end
        table.insert(list, 1, ARGV[1])
      else
        if not index then return 404 end
        table.remove(list, index)
      end
      redis.call('SET', KEYS[1], #list == 0 and '[]' or cjson.encode(list))
      return 200
    `, 1, CATEGORY_INDEX_KEY, name, add ? 'add' : 'remove', MAX_CATEGORIES);
    if (status !== 200) fail(status, name);
    return;
  }
  const operation = pending.then(async () => {
    const list = await getCategories();
    if (add && list.includes(name)) fail(409, name);
    if (add && list.length >= MAX_CATEGORIES) fail(400, name);
    if (!add && !list.includes(name)) fail(404, name);
    await store.set(CATEGORY_INDEX_KEY, add ? [name, ...list] : list.filter(c => c !== name));
  });
  pending = operation.catch(() => {});
  return operation;
}

function fail(status, name) {
  const reason = { 409: 'already exists', 404: 'not found', 400: 'exceeds taxonomy capacity' };
  throw Object.assign(new Error('category "' + name + '" ' + reason[status]), { status });
}

export const createCategory = category => mutate(category, true);
export const deleteCategory = category => mutate(category, false);

export async function validatePayerCategory(req, res, next) {
  const category = req.body?.category;
  if (category == null) return next();
  try {
    const taxonomy = await getCategories();
    if (taxonomy.length) {
      const normalized = typeof category === 'string' ? category.trim().toLowerCase() : '';
      if (!taxonomy.includes(normalized)) return res.status(400).json({ error: 'unknown category' });
      req.body.category = normalized;
    }
    return next();
  } catch (err) {
    return next(err);
  }
}
