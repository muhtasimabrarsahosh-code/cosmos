// lib/feeds/bookmarks.ts
//
// Moves saved items from an item's previous id to its current one. Ids used to be made from text
// in which numeric references, such as "&#38;", were not decoded, so some of them have changed.
// Safe to import in the browser: it uses no Node.js modules.

import type { ContentItem } from "./types";

const FEED_ITEM_ID = /^rss-[0-9a-f]{64}$/;

/** Checks an untrusted previous id. Returns it only if it is a real feed item id and differs. */
export function toLegacyId(value: unknown, id: string): string | undefined {
  if (typeof value !== "string" || value === id) return undefined;
  return FEED_ITEM_ID.test(value) && FEED_ITEM_ID.test(id) ? value : undefined;
}

/** Maps each previous id to the current one. An id that a listed item still uses is never moved. */
export function legacyIdMap(items: readonly ContentItem[]): Map<string, string> {
  const currentIds = new Set(items.map((item) => item.id));
  const map = new Map<string, string>();
  for (const { id, legacyId } of items) {
    if (legacyId && !currentIds.has(legacyId) && !map.has(legacyId)) map.set(legacyId, id);
  }
  return map;
}

/**
 * Replaces previous ids and merges duplicates. The order is kept, and an entry that already has the
 * current id keeps its place. Returns the same array if there is nothing to move.
 */
export function migrateBookmarkIds(ids: string[], map: ReadonlyMap<string, string>): string[] {
  if (!ids.some((id) => map.has(id))) return ids;

  const existing = new Set(ids);
  const migrated = ids.flatMap((id) => {
    const newId = map.get(id);
    if (newId === undefined) return [id];
    return existing.has(newId) ? [] : [newId];
  });
  return [...new Set(migrated)];
}

/** False for an empty title, and for the one the parser gives items without a title. */
function isRealTitle(title: string): boolean {
  return title.trim() !== "" && title.trim() !== "Untitled";
}

/**
 * Merges two saved copies of one item. The current one wins, and the previous one only fills in what
 * it lacks: a missing field, such as the date, a real title, or a description.
 */
function mergeSavedItems(previous: ContentItem, current: ContentItem): ContentItem {
  const merged = { ...previous, ...current };
  if (!isRealTitle(current.title) && isRealTitle(previous.title)) merged.title = previous.title;
  if (!current.description.trim()) merged.description = previous.description;
  return merged;
}

/**
 * Does the same for saved copies. Only the id changes, unless both copies exist and are merged.
 */
export function migrateSavedItems(items: ContentItem[], map: ReadonlyMap<string, string>): ContentItem[] {
  if (!items.some((item) => map.has(item.id))) return items;

  const byId = new Map(items.filter((item) => !map.has(item.id)).map((item) => [item.id, item]));
  for (const item of items) {
    const newId = map.get(item.id);
    if (newId === undefined) continue;
    const current = byId.get(newId);
    byId.set(newId, current ? mergeSavedItems(item, current) : { ...item, id: newId });
  }
  return migrateBookmarkIds(items.map((item) => item.id), map).flatMap((id) => byId.get(id) ?? []);
}
