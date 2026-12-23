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

/**
 * Create a new category. Validates that it's a non-empty string and not
 * already in the taxonomy.
 */
export async function createCategory(category) {
  const normalized = String(category).trim().toLowerCase();
  if (normalized === '') {
    throw new Error('category cannot be empty');
  }
  const existing = await getCategories();
  if (existing.includes(normalized)) {
    throw new Error(`category "${normalized}" already exists`);
  }
  await store.set(CATEGORY_INDEX_KEY, [normalized, ...existing]);
}

/**
 * Delete a category from the taxonomy.
 */
export async function deleteCategory(category) {
  const normalized = String(category).trim().toLowerCase();
  const existing = await getCategories();
  const updated = existing.filter((c) => c !== normalized);
  if (updated.length === existing.length) {
    throw new Error(`category "${normalized}" not found`);
  }
  await store.set(CATEGORY_INDEX_KEY, updated);
}
