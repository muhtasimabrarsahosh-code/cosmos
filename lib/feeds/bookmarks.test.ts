// lib/feeds/bookmarks.test.ts
//
// Tests for moving saved items to their current ids. Run with "npm test".

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { legacyIdMap, migrateBookmarkIds, migrateSavedItems, toLegacyId } from "@/lib/feeds/bookmarks";
import { parseFeed } from "@/lib/feeds/parse";
import type { ContentItem } from "@/lib/feeds/types";

const feedId = (digit: string) => `rss-${digit.repeat(64)}`;
const OLD = feedId("a");
const NEW = feedId("b");
const OTHER = feedId("c");
const MAP = new Map([[OLD, NEW]]);

function saved(id: string, extra: Partial<ContentItem> = {}): ContentItem {
  return { id, title: "T", sourceName: "S", type: "Articles", description: "D", url: "https://example.com/", ...extra };
}

describe("bookmark migration", () => {
  test("moves a bookmark to the current id and keeps the order", () => {
    assert.deepEqual(migrateBookmarkIds(["item-1", OLD, OTHER], MAP), ["item-1", NEW, OTHER]);
  });

  test("moves a saved copy and keeps everything else in it", () => {
    const old = saved(OLD, {
      title: "Old title", type: "Research", publishedAt: "2026-01-01T00:00:00.000Z",
      url: "https://example.com/?a=1&#38;b=2", thumbnailUrl: "https://i.ytimg.com/x.jpg",
    });
    assert.deepEqual(migrateSavedItems([saved("item-1"), old, saved(OTHER)], MAP), [
      saved("item-1"), { ...old, id: NEW }, saved(OTHER),
    ]);
    assert.equal(old.id, OLD, "the original must not be changed");
  });

  test("merges the previous and current entries, in either order", () => {
    assert.deepEqual(migrateBookmarkIds([OLD, OTHER, NEW], MAP), [OTHER, NEW]);
    assert.deepEqual(migrateBookmarkIds([NEW, OTHER, OLD], MAP), [NEW, OTHER]);

    const old = saved(OLD, { title: "Old", publishedAt: "2026-01-01T00:00:00.000Z" });
    const current = saved(NEW, { title: "Current" });
    const merged = { ...current, publishedAt: old.publishedAt };
    assert.deepEqual(migrateSavedItems([old, saved(OTHER), current], MAP), [saved(OTHER), merged]);
    assert.deepEqual(migrateSavedItems([current, saved(OTHER), old], MAP), [merged, saved(OTHER)]);
  });

  /** Merges a previous and a current copy, in both orders, and checks that both give the same item. */
  function merge(previous: Partial<ContentItem>, current: Partial<ContentItem>): ContentItem {
    const [old, newer] = [saved(OLD, previous), saved(NEW, current)];
    const merged = migrateSavedItems([old, newer], MAP);
    assert.equal(merged.length, 1);
    assert.deepEqual(migrateSavedItems([newer, old], MAP), merged);
    assert.equal(migrateSavedItems(merged, MAP), merged, "repeating it must change nothing");
    return merged[0];
  }

  test("keeps the previous title when the current one is empty", () => {
    for (const title of ["", "  "]) {
      assert.deepEqual(merge({ title: "Real title" }, { title }), saved(NEW, { title: "Real title" }));
    }
  });

  test("keeps the previous title when the current one is Untitled", () => {
    assert.deepEqual(merge({ title: "Real title" }, { title: "Untitled" }), saved(NEW, { title: "Real title" }));
    // With no real title in either copy, the current one stays.
    assert.equal(merge({ title: "" }, { title: "Untitled" }).title, "Untitled");
    // A title that only contains the word is a real one.
    assert.equal(merge({ title: "Old" }, { title: "Untitled Goose Game" }).title, "Untitled Goose Game");
  });

  test("keeps the previous description when the current one is empty", () => {
    for (const description of ["", "  "]) {
      assert.deepEqual(merge({ description: "Useful text" }, { description }), saved(NEW, { description: "Useful text" }));
    }
  });

  test("keeps the current copy's updated fields", () => {
    const previous: Partial<ContentItem> = {
      title: "Old title", description: "Old text", sourceName: "Old source", type: "Articles",
      publishedAt: "2026-01-01T00:00:00.000Z", url: "https://example.com/old", thumbnailUrl: "https://i.ytimg.com/old.jpg",
    };
    const updated: Partial<ContentItem> = {
      title: "New title", description: "New text", sourceName: "New source", type: "Research",
      publishedAt: "2026-02-02T00:00:00.000Z", url: "https://example.com/new", thumbnailUrl: "https://i.ytimg.com/new.jpg",
    };
    assert.deepEqual(merge(previous, updated), saved(NEW, updated));
    // Restoring the title and description doesn't bring back anything else.
    assert.deepEqual(
      merge(previous, { ...updated, title: "Untitled", description: "" }),
      saved(NEW, { ...updated, title: "Old title", description: "Old text" })
    );
  });

  test("merges two previous ids of the same item", () => {
    const map = new Map([[OLD, NEW], [OTHER, NEW]]);
    assert.deepEqual(migrateBookmarkIds([OLD, "item-1", OTHER], map), [NEW, "item-1"]);
    assert.deepEqual(migrateSavedItems([saved(OLD), saved(OTHER)], map).map((item) => item.id), [NEW]);
  });

  test("changes nothing when repeated", () => {
    const ids = migrateBookmarkIds([OLD, OTHER, NEW], MAP);
    const items = migrateSavedItems([saved(OLD), saved(OTHER)], MAP);
    // The same array means React doesn't render or save again.
    assert.equal(migrateBookmarkIds(ids, MAP), ids);
    assert.equal(migrateSavedItems(items, MAP), items);
  });

  test("leaves unrelated bookmarks alone", () => {
    const ids = ["item-1", OTHER, "yt-abc"];
    const items = ids.map((id) => saved(id));
    assert.equal(migrateBookmarkIds(ids, MAP), ids);
    assert.equal(migrateSavedItems(items, MAP), items);
    assert.equal(migrateBookmarkIds(ids, new Map()), ids);
  });

  test("never moves an id that a listed item still uses", () => {
    assert.equal(legacyIdMap([saved(NEW, { legacyId: OLD }), saved(OLD)]).size, 0);
    assert.deepEqual([...legacyIdMap([saved(NEW, { legacyId: OLD }), saved(OTHER)])], [[OLD, NEW]]);
  });

  test("accepts only feed item ids as previous ids", () => {
    assert.equal(toLegacyId(OLD, NEW), OLD);
    for (const value of [undefined, null, 1, "", "item-1", NEW, `${OLD}0`, OLD.toUpperCase()]) {
      assert.equal(toLegacyId(value, NEW), undefined, String(value));
    }
    assert.equal(toLegacyId(OLD, "item-1"), undefined);
  });

  test("moves a bookmark made before the change, using a parsed feed", () => {
    // The id Cosmos gave this item at commit 7f7aa6e.
    const before = "rss-8321b9f5c89adbb59da0a5fe59b06675c236eea12e07bafcdb850532cadd3fc9";
    const xml =
      `<rss version="2.0"><channel><title>T</title><item><title>A</title><link>https://example.com/p</link>` +
      `<guid isPermaLink="false">https://example.com/?post_type=x&#038;p=5</guid></item></channel></rss>`;
    const result = parseFeed({ xml, feedUrl: "https://example.com/feed", fallbackSourceName: "S" });
    assert.ok(result.ok);
    const [item] = result.items;
    assert.notEqual(item.id, before);
    assert.deepEqual(migrateBookmarkIds([before], legacyIdMap(result.items)), [item.id]);
  });
});
