"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import dynamic from "next/dynamic";
import { legacyIdMap, migrateBookmarkIds, migrateSavedItems, toLegacyId } from "@/lib/feeds/bookmarks";
import { CONTENT_TYPES, SOURCE_TYPES } from "@/lib/feeds/types";
import type { ContentItem, ContentType, FeedErrorCode, SourceType } from "@/lib/feeds/types";

// This client component never imports security.ts, parse.ts, or normalize.ts.
// Those modules use Node.js built-ins and only run on the server, behind the API routes.

type NavItem = "My Feed" | "Discover" | "Topics" | "Saved" | "Sources" | "Settings";
type FilterTab = "All" | ContentType;

const NAV_ITEMS: NavItem[] = ["My Feed", "Discover", "Topics", "Saved", "Sources", "Settings"];
const FILTER_TABS: FilterTab[] = ["All", "Articles", "Videos", "Discussions", "Research"];

/** Sections that aren't built yet. They are labelled and can't be opened. */
const COMING_SOON_NAV: ReadonlySet<NavItem> = new Set<NavItem>(["Discover", "Settings"]);

/** Source types Cosmos can load today. The others are labelled and can't be added. */
const SUPPORTED_SOURCE_TYPES: ReadonlySet<SourceType> = new Set<SourceType>(["RSS Feed", "YouTube"]);
const COMING_SOON_LABEL = "Coming soon";

const TOPICS_STORAGE_KEY = "cosmos:topics";
const SOURCES_STORAGE_KEY = "cosmos:sources";
const BOOKMARKS_STORAGE_KEY = "cosmos:bookmarks";
const SAVED_ITEMS_STORAGE_KEY = "cosmos:saved-items";

const MAX_SOURCE_NAME_LENGTH = 60;
const MAX_SAVED = 500;
const GENERIC_FEED_ERROR = "Cosmos couldn't load this feed.";
const GENERIC_VIDEO_ERROR = "Cosmos couldn't load this channel.";
const FEED_ERROR_CODES: readonly string[] = [
  "invalid_url",
  "blocked",
  "timeout",
  "too_large",
  "bad_content_type",
  "http_error",
  "parse_failed",
  "unknown",
];

/** Approved hosts for thumbnail images. Anything else is dropped. */
const THUMBNAIL_HOSTS: ReadonlySet<string> = new Set(["i.ytimg.com", "yt3.ggpht.com"]);

/** Channel IDs: "UC" followed by exactly 22 letters, digits, hyphens, or underscores. */
const CHANNEL_ID_PATTERN = /^UC[A-Za-z0-9_-]{22}$/;

type Source = {
  id: string;
  name: string;
  url: string;
  type: SourceType;
  enabled: boolean;
};

/** Result of one source, as returned by an API route (already checked on the client). */
type SourceFeedState =
  | { status: "ok"; items: ContentItem[] }
  | { status: "error"; errorCode: FeedErrorCode; message: string };

/** A stored result, tagged with the URL and name it was fetched for. */
type StoredFeedState = { url: string; name: string; state: SourceFeedState };

type RssTarget = { id: string; url: string; name: string };
type YouTubeTarget = { id: string; channelId: string; name: string };

type FeedStatus = {
  hydrated: boolean;
  demoMode: boolean;
  loading: boolean;
  refreshing: boolean;
  allFailed: boolean;
  sourceCount: number;
  failures: { name: string; message: string }[];
  onRefresh: () => void;
};

/* ------------------------------------------------------------------ */
/* Globe (client-only, loaded lazily so Three.js never runs on server) */
/* ------------------------------------------------------------------ */

const Globe = dynamic(() => import("../components/Globe").then((mod) => mod.Globe), {
  ssr: false,
  loading: () => <GlobePlaceholder />,
});

/** Same size and shape as the globe, so the page doesn't jump when it loads. */
function GlobePlaceholder() {
  return <div aria-hidden="true" className="aspect-square w-full rounded-full bg-black" />;
}

/** Centred globe shown above the heading on My Feed only. */
function GlobeHero({ items }: { items: ContentItem[] }) {
  return (
    <div className="mx-auto mb-10 w-[clamp(300px,80vw,340px)] sm:w-[400px] lg:w-[440px]">
      <Globe items={items} />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Demo content (shown only when no RSS or YouTube source is enabled)  */
/* ------------------------------------------------------------------ */

const FEED_ITEMS: ContentItem[] = [
  {
    id: "item-01",
    title: "The quiet return of the printed map",
    sourceName: "The Atlas Journal",
    type: "Articles",
    description:
      "Cartographers and travel publishers explain why paper maps are finding a new audience among hikers and urban explorers.",
    publishedAt: "2026-11-27T09:00:00Z",
    url: "https://example.com/articles/printed-map-revival",
  },
  {
    id: "item-02",
    title: "Why battery recycling is becoming a grid priority",
    sourceName: "Current Energy Review",
    type: "Articles",
    description:
      "As large battery packs reach end of life, utilities are looking at recycling and second-life storage to ease supply pressure.",
    publishedAt: "2026-11-24T14:30:00Z",
    url: "https://example.com/articles/battery-recycling-grid",
  },
  {
    id: "item-03",
    title: "Inside the lab teaching robots to fold laundry",
    sourceName: "Tech Ledger",
    type: "Articles",
    description:
      "A look at the imitation-learning approach that lets household robots handle soft, unpredictable materials one fold at a time.",
    publishedAt: "2026-11-20T11:15:00Z",
    url: "https://example.com/articles/robots-fold-laundry",
  },
  {
    id: "item-04",
    title: "A short history of the public library's reinvention",
    sourceName: "Civic Quarterly",
    type: "Articles",
    description:
      "From reading rooms to tool libraries, how public libraries have kept adapting to remain central to their communities.",
    publishedAt: "2026-11-12T08:45:00Z",
    url: "https://example.com/articles/public-library-reinvention",
  },
  {
    id: "item-05",
    title: "How a single river shaped three empires",
    sourceName: "Deep Time Explained",
    type: "Videos",
    description:
      "A 22-minute documentary tracing how control of one river valley influenced trade, warfare, and irrigation across centuries.",
    publishedAt: "2026-11-25T16:00:00Z",
    url: "https://example.com/videos/river-three-empires",
  },
  {
    id: "item-06",
    title: "Building a pocket-sized weather station from scratch",
    sourceName: "Maker Workshop",
    type: "Videos",
    description:
      "Step-by-step build of a low-cost sensor station with temperature, humidity, and pressure logging to a small display.",
    publishedAt: "2026-11-21T10:00:00Z",
    url: "https://example.com/videos/pocket-weather-station",
  },
  {
    id: "item-07",
    title: "The science of sourdough fermentation, explained",
    sourceName: "Kitchen Lab",
    type: "Videos",
    description:
      "Why wild yeast and lactic acid bacteria behave the way they do, and how temperature changes the flavour of your loaf.",
    publishedAt: "2026-11-16T18:20:00Z",
    url: "https://example.com/videos/sourdough-fermentation-science",
  },
  {
    id: "item-08",
    title: "A tour of the rover's newest cave survey",
    sourceName: "Orbit Notes",
    type: "Videos",
    description:
      "Mission engineers walk through the imaging data from the latest survey of a lava-tube entrance and what it could reveal.",
    publishedAt: "2026-11-09T13:00:00Z",
    url: "https://example.com/videos/rover-cave-survey",
  },
  {
    id: "item-09",
    title: "What's the most underrated feature of your programming language?",
    sourceName: "Developer Community Forum",
    type: "Discussions",
    description:
      "Hundreds of replies share lesser-known language features, from pattern matching to clever standard library helpers.",
    publishedAt: "2026-11-26T12:10:00Z",
    url: "https://example.com/discussions/underrated-language-features",
  },
  {
    id: "item-10",
    title: "How do you handle burnout during long research projects?",
    sourceName: "Graduate Students Forum",
    type: "Discussions",
    description:
      "Students and early-career researchers compare routines, boundaries, and support networks that have helped them keep going.",
    publishedAt: "2026-11-18T19:45:00Z",
    url: "https://example.com/discussions/research-burnout",
  },
  {
    id: "item-11",
    title: "Which open-source licenses are you choosing for side projects?",
    sourceName: "Open Source Circle",
    type: "Discussions",
    description:
      "A thread comparing permissive and copyleft licenses, with practical notes on contributions, forks, and commercial use.",
    publishedAt: "2026-11-11T07:30:00Z",
    url: "https://example.com/discussions/open-source-licenses",
  },
  {
    id: "item-12",
    title: "Sparse attention patterns in long-context language models",
    sourceName: "arXiv Preprints (Demo)",
    type: "Research",
    description:
      "The authors compare structured sparsity schemes and report accuracy and memory trade-offs on long-document benchmarks.",
    publishedAt: "2026-11-22T00:00:00Z",
    url: "https://example.com/research/sparse-attention-long-context",
  },
  {
    id: "item-13",
    title: "Groundwater recharge rates under shifting rainfall",
    sourceName: "Earth Systems Journal",
    type: "Research",
    description:
      "A multi-decade study linking changing rainfall intensity to slower and uneven recharge in several aquifer systems.",
    publishedAt: "2026-11-14T00:00:00Z",
    url: "https://example.com/research/groundwater-recharge-rainfall",
  },
  {
    id: "item-14",
    title: "A replication study on urban heat islands in tropical cities",
    sourceName: "Environmental Research Letters (Demo)",
    type: "Research",
    description:
      "Researchers re-run earlier heat island measurements across eight tropical cities, testing how green cover changes the results.",
    publishedAt: "2026-11-05T00:00:00Z",
    url: "https://example.com/research/urban-heat-island-replication",
  },
];

const DEMO_BY_ID: ReadonlyMap<string, ContentItem> = new Map(
  FEED_ITEMS.map((item) => [item.id, item])
);

const TYPE_BADGE_CLASSES: Record<ContentType, string> = {
  Articles: "bg-indigo-50 text-indigo-600 ring-indigo-100",
  Videos: "bg-rose-50 text-rose-600 ring-rose-100",
  Discussions: "bg-emerald-50 text-emerald-600 ring-emerald-100",
  Research: "bg-amber-50 text-amber-700 ring-amber-100",
};

/* ------------------------------------------------------------------ */
/* Client-safe validation helpers                                      */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Returns a normalised http(s) link without credentials, or null. */
function toSafeLink(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Returns an https thumbnail URL only if it is on an approved YouTube image host.
 * Anything else is dropped, so unexpected hosts never reach an <img> tag.
 */
function toSafeThumbnailUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return undefined;
    if (url.username || url.password || url.port) return undefined;
    if (!THUMBNAIL_HOSTS.has(url.hostname.toLowerCase())) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/**
 * Checks a value from localStorage or an API and returns a clean ContentItem,
 * or null. Both sources can be edited or malformed, so every field is checked.
 * The optional thumbnail is kept only if it passes the approved-host check.
 */
function sanitizeContentItem(value: unknown): ContentItem | null {
  if (!isRecord(value)) return null;

  const { id, title, sourceName, type, description, publishedAt, url } = value;

  if (typeof id !== "string" || id.length === 0 || id.length > 200) return null;
  if (typeof title !== "string" || !title.trim()) return null;
  if (typeof sourceName !== "string") return null;
  if (typeof type !== "string" || !(CONTENT_TYPES as readonly string[]).includes(type)) return null;
  if (typeof description !== "string") return null;
  // A missing date is allowed (the item is undated), but a malformed one is not.
  if (publishedAt !== undefined && typeof publishedAt !== "string") return null;
  const published = publishedAt === undefined ? null : Date.parse(publishedAt);
  if (published !== null && !Number.isFinite(published)) return null;
  if (typeof url !== "string") return null;

  const safeUrl = toSafeLink(url);
  if (!safeUrl) return null;

  const item: ContentItem = {
    id,
    title: title.slice(0, 300),
    sourceName: sourceName.slice(0, 200) || "Unknown source",
    type: type as ContentType,
    description: description.slice(0, 1000),
    url: safeUrl,
  };
  if (published !== null) item.publishedAt = new Date(published).toISOString();

  const thumbnailUrl = toSafeThumbnailUrl(value.thumbnailUrl);
  if (thumbnailUrl) item.thumbnailUrl = thumbnailUrl;

  const legacyId = toLegacyId(value.legacyId, id);
  if (legacyId) item.legacyId = legacyId;

  return item;
}

/* ------------------------------------------------------------------ */
/* Source URL helpers                                                  */
/* ------------------------------------------------------------------ */

/** Returns a normalised http(s) URL string, or null if the URL is invalid. */
function normalizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname.includes(".") && url.hostname !== "localhost") return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Accepts a bare "UC…" channel ID or a "youtube.com/channel/UC…" link, and returns
 * the canonical channel URL. Handles (@name), other YouTube pages, and anything
 * else return null.
 */
function toYouTubeChannelUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (CHANNEL_ID_PATTERN.test(trimmed)) {
    return `https://www.youtube.com/channel/${trimmed}`;
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;

  const host = url.hostname.toLowerCase();
  const isYouTubeHost =
    host === "youtube.com" || host === "www.youtube.com" || host === "m.youtube.com";
  if (!isYouTubeHost) return null;

  const match = /^\/channel\/(UC[A-Za-z0-9_-]{22})\/?$/.exec(url.pathname);
  if (!match) return null;

  return `https://www.youtube.com/channel/${match[1]}`;
}

/** Extracts the channel ID from a stored canonical YouTube channel URL. */
function channelIdFromUrl(url: string): string | null {
  const match = /\/channel\/(UC[A-Za-z0-9_-]{22})$/.exec(url);
  return match ? match[1] : null;
}

/** A key used to detect duplicate URLs, ignoring case and a trailing slash. */
function urlKey(url: string): string {
  return url.toLowerCase().replace(/\/+$/, "");
}

/* ------------------------------------------------------------------ */
/* Storage helpers                                                     */
/* ------------------------------------------------------------------ */

/** Reads and validates topics from localStorage. Only called from useEffect (browser only). */
function loadStoredTopics(): string[] {
  try {
    const raw = window.localStorage.getItem(TOPICS_STORAGE_KEY);
    if (!raw) return [];

    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const seen = new Set<string>();
    const cleaned: string[] = [];

    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const name = item.trim().replace(/\s+/g, " ");
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cleaned.push(name);
    }

    return cleaned;
  } catch {
    return [];
  }
}

/** Persists topics to localStorage, ignoring storage errors. */
function saveStoredTopics(topics: string[]): void {
  try {
    window.localStorage.setItem(TOPICS_STORAGE_KEY, JSON.stringify(topics));
  } catch {
    // Storage unavailable; the app keeps working in memory.
  }
}

function isSourceType(value: unknown): value is SourceType {
  return typeof value === "string" && (SOURCE_TYPES as readonly string[]).includes(value);
}

/**
 * Reads and validates sources from localStorage. Invalid entries are dropped.
 * YouTube sources must hold a canonical channel URL; anything else is dropped.
 */
function loadStoredSources(): Source[] {
  try {
    const raw = window.localStorage.getItem(SOURCES_STORAGE_KEY);
    if (!raw) return [];

    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const seenUrls = new Set<string>();
    const cleaned: Source[] = [];

    for (const item of parsed) {
      if (!isRecord(item)) continue;

      const { id, name, url, type, enabled } = item;

      if (typeof id !== "string" || !id) continue;
      if (typeof name !== "string" || !name.trim()) continue;
      if (typeof url !== "string") continue;
      if (!isSourceType(type)) continue;
      if (typeof enabled !== "boolean") continue;

      const safeUrl = type === "YouTube" ? toYouTubeChannelUrl(url) : normalizeUrl(url);
      if (!safeUrl) continue;

      const key = urlKey(safeUrl);
      if (seenUrls.has(key)) continue;
      seenUrls.add(key);

      cleaned.push({
        id,
        name: name.trim().slice(0, MAX_SOURCE_NAME_LENGTH),
        url: safeUrl,
        type,
        enabled,
      });
    }

    return cleaned;
  } catch {
    return [];
  }
}

/** Persists sources to localStorage, ignoring storage errors. */
function saveStoredSources(sources: Source[]): void {
  try {
    window.localStorage.setItem(SOURCES_STORAGE_KEY, JSON.stringify(sources));
  } catch {
    // Storage unavailable; the app keeps working in memory.
  }
}

/**
 * Reads saved bookmark ids. Demo ids and real ids are both kept, so no
 * existing bookmark is lost. Only the basic shape is checked.
 */
function loadStoredBookmarks(): string[] {
  try {
    const raw = window.localStorage.getItem(BOOKMARKS_STORAGE_KEY);
    if (!raw) return [];

    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const seen = new Set<string>();
    const cleaned: string[] = [];

    for (const item of parsed) {
      if (typeof item !== "string") continue;
      if (item.length === 0 || item.length > 200) continue;
      if (seen.has(item)) continue;
      seen.add(item);
      cleaned.push(item);
    }

    return cleaned.slice(-MAX_SAVED);
  } catch {
    return [];
  }
}

/** Persists bookmark ids to localStorage, ignoring storage errors. */
function saveStoredBookmarks(ids: string[]): void {
  try {
    window.localStorage.setItem(BOOKMARKS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Storage unavailable; the app keeps working in memory.
  }
}

/** Reads saved article snapshots. Each one is validated, and invalid ones are dropped. */
function loadStoredSavedItems(): ContentItem[] {
  try {
    const raw = window.localStorage.getItem(SAVED_ITEMS_STORAGE_KEY);
    if (!raw) return [];

    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const seen = new Set<string>();
    const cleaned: ContentItem[] = [];

    for (const entry of parsed) {
      const item = sanitizeContentItem(entry);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      cleaned.push(item);
    }

    return cleaned.slice(-MAX_SAVED);
  } catch {
    return [];
  }
}

/** Persists article snapshots to localStorage, ignoring storage errors. */
function saveStoredSavedItems(items: ContentItem[]): void {
  try {
    window.localStorage.setItem(SAVED_ITEMS_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Storage unavailable; the app keeps working in memory.
  }
}

/** Creates a reasonably unique id without relying on newer browser APIs. */
function createId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Formats a date in UTC so server and browser render the same text (no hydration mismatch). */
const DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function formatDate(iso: string): string {
  return DATE_FORMATTER.format(new Date(iso));
}

/** Sort value for an item's date. Missing or invalid dates count as oldest, so they sort last. */
function publishedTime(item: ContentItem): number {
  const time = Date.parse(item.publishedAt ?? "");
  return Number.isFinite(time) ? time : 0;
}

/* ------------------------------------------------------------------ */
/* Feed loading                                                        */
/* ------------------------------------------------------------------ */

/** Turns the JSON from /api/feed or /api/youtube into a SourceFeedState. Never throws. */
function interpretApiResponse(data: unknown, genericError: string): SourceFeedState {
  if (!isRecord(data)) {
    return { status: "error", errorCode: "unknown", message: genericError };
  }

  if (data.ok === true) {
    const rawItems: unknown[] = Array.isArray(data.items) ? data.items : [];
    const items = rawItems
      .map((raw) => sanitizeContentItem(raw))
      .filter((item): item is ContentItem => item !== null);
    return { status: "ok", items };
  }

  const errorCode: FeedErrorCode =
    typeof data.errorCode === "string" && FEED_ERROR_CODES.includes(data.errorCode)
      ? (data.errorCode as FeedErrorCode)
      : "unknown";
  const message = typeof data.message === "string" ? data.message.slice(0, 300) : genericError;

  return { status: "error", errorCode, message };
}

/**
 * Fetches one RSS source through /api/feed. Returns null only when the request
 * was cancelled, so stale responses can be ignored. Never throws.
 */
async function fetchRssFeed(
  target: RssTarget,
  forceRefresh: boolean,
  signal: AbortSignal
): Promise<SourceFeedState | null> {
  const params = new URLSearchParams({ url: target.url, name: target.name });
  if (forceRefresh) params.set("refresh", "1");

  try {
    const response = await fetch(`/api/feed?${params.toString()}`, {
      // Manual refresh bypasses the browser cache. Normal loads may use it.
      cache: forceRefresh ? "no-store" : "default",
      signal,
    });
    const data: unknown = await response.json().catch(() => null);
    return interpretApiResponse(data, GENERIC_FEED_ERROR);
  } catch {
    if (signal.aborted) return null;
    return {
      status: "error",
      errorCode: "unknown",
      message: "Cosmos couldn't reach this feed right now.",
    };
  }
}

/**
 * Fetches one YouTube channel through /api/youtube. Returns null only when the
 * request was cancelled. Never throws.
 */
async function fetchYouTubeChannel(
  target: YouTubeTarget,
  forceRefresh: boolean,
  signal: AbortSignal
): Promise<SourceFeedState | null> {
  const params = new URLSearchParams({ channelId: target.channelId });
  if (forceRefresh) params.set("refresh", "1");

  try {
    const response = await fetch(`/api/youtube?${params.toString()}`, {
      cache: forceRefresh ? "no-store" : "default",
      signal,
    });
    const data: unknown = await response.json().catch(() => null);
    return interpretApiResponse(data, GENERIC_VIDEO_ERROR);
  } catch {
    if (signal.aborted) return null;
    return {
      status: "error",
      errorCode: "unknown",
      message: "Cosmos couldn't reach this channel right now.",
    };
  }
}

/* ------------------------------------------------------------------ */
/* Icons and small components                                          */
/* ------------------------------------------------------------------ */

function Icon({
  children,
  className = "h-5 w-5",
  filled = false,
}: {
  children: ReactNode;
  className?: string;
  filled?: boolean;
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      {children}
    </svg>
  );
}

const NAV_ICONS: Record<NavItem, ReactNode> = {
  "My Feed": <path d="M4 6h16M4 12h16M4 18h10" />,
  Discover: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m15.5 8.5-2 5-5 2 2-5 5-2z" />
    </>
  ),
  Topics: <path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />,
  Saved: <path d="M6 4h12v17l-6-4-6 4z" />,
  Sources: (
    <>
      <path d="M12 3 3 8l9 5 9-5-9-5z" />
      <path d="m3 13 9 5 9-5" />
    </>
  ),
  Settings: (
    <>
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </>
  ),
};

const BOOKMARK_PATH = <path d="M6 4h12v17l-6-4-6 4z" />;

function Logo() {
  return (
    <div className="flex items-center gap-2.5">
      <div className="relative flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-500 to-violet-600 shadow-sm">
        <span className="absolute h-4 w-7 rotate-[-22deg] rounded-[50%] border border-white/70" />
        <span className="h-1.5 w-1.5 rounded-full bg-white" />
      </div>
      <span className="text-[15px] font-semibold tracking-tight text-neutral-900">Cosmos</span>
    </div>
  );
}

function Sidebar({
  active,
  onSelect,
  open,
  onClose,
}: {
  active: NavItem;
  onSelect: (item: NavItem) => void;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <>
      {open && (
        <div
          onClick={onClose}
          className="fixed inset-0 z-30 bg-neutral-900/20 backdrop-blur-[2px] lg:hidden"
        />
      )}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-64 flex-col border-r border-neutral-200/80 bg-white/95 px-4 py-6 backdrop-blur transition-transform duration-300 ease-out lg:sticky lg:top-0 lg:h-screen lg:translate-x-0 ${
          open ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="flex items-center justify-between px-2">
          <Logo />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close menu"
            className="rounded-lg p-1.5 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 lg:hidden"
          >
            <Icon className="h-5 w-5">
              <path d="M6 6l12 12M18 6 6 18" />
            </Icon>
          </button>
        </div>

        <nav className="mt-8 flex flex-col gap-1">
          {NAV_ITEMS.map((item) => {
            const isActive = item === active;
            const comingSoon = COMING_SOON_NAV.has(item);
            return (
              <button
                key={item}
                type="button"
                onClick={() => onSelect(item)}
                disabled={comingSoon}
                aria-current={isActive ? "page" : undefined}
                className={`group flex items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-medium transition-colors ${
                  isActive
                    ? "bg-neutral-900 text-white shadow-sm"
                    : comingSoon
                      ? "cursor-not-allowed text-neutral-400"
                      : "text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900"
                }`}
              >
                <Icon className="h-[18px] w-[18px] shrink-0">{NAV_ICONS[item]}</Icon>
                {item}
                {comingSoon && (
                  <span className="ml-auto text-[11px] text-neutral-500">{COMING_SOON_LABEL}</span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="mt-auto rounded-2xl border border-neutral-200/80 bg-neutral-50/70 p-4">
          <p className="text-xs font-medium text-neutral-900">Build your universe</p>
          <p className="mt-1 text-xs leading-relaxed text-neutral-500">
            Follow topics and sources to shape the content you see here.
          </p>
        </div>
      </aside>
    </>
  );
}

function DemoBadge() {
  return (
    <div className="mt-5 inline-flex flex-wrap items-center gap-2 rounded-full border border-neutral-200 bg-white px-3 py-1.5 text-xs text-neutral-500 shadow-sm">
      <span className="inline-flex items-center gap-1.5 font-semibold text-neutral-900">
        <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
        Demo content
      </span>
      <span>Sample items for preview only, not live articles.</span>
    </div>
  );
}

function LiveBadge({
  sourceCount,
  busy,
  onRefresh,
}: {
  sourceCount: number;
  busy: boolean;
  onRefresh: () => void;
}) {
  return (
    <div className="mt-5 inline-flex flex-wrap items-center gap-3 rounded-full border border-neutral-200 bg-white py-1.5 pl-3 pr-1.5 text-xs text-neutral-500 shadow-sm">
      <span className="inline-flex items-center gap-1.5 font-semibold text-neutral-900">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
        Live from {sourceCount} {sourceCount === 1 ? "source" : "sources"}
      </span>
      <button
        type="button"
        onClick={onRefresh}
        disabled={busy}
        aria-busy={busy}
        className="rounded-full px-2.5 py-1 font-medium text-neutral-700 transition hover:bg-neutral-100 disabled:opacity-50"
      >
        {busy ? "Refreshing…" : "Refresh"}
      </button>
    </div>
  );
}

/** A dashed status box used for loading, error and empty states. */
function StateBox({
  title,
  text,
  children,
}: {
  title: string;
  text: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-neutral-300 bg-white px-6 py-14 text-center">
      <h2 className="text-lg font-semibold tracking-tight text-neutral-900">{title}</h2>
      <p className="mt-2 max-w-sm text-sm leading-relaxed text-neutral-500">{text}</p>
      {children}
    </div>
  );
}

function FailureList({ failures }: { failures: { name: string; message: string }[] }) {
  return (
    <ul className="mt-4 space-y-1 text-xs text-neutral-500">
      {failures.map((failure, index) => (
        <li key={`${failure.name}-${index}`}>
          <span className="font-medium text-neutral-700">{failure.name}:</span> {failure.message}
        </li>
      ))}
    </ul>
  );
}

function RetryButton({ busy, onRetry }: { busy: boolean; onRetry: () => void }) {
  return (
    <button
      type="button"
      onClick={onRetry}
      disabled={busy}
      className="mt-5 rounded-full border border-neutral-200 bg-white px-5 py-2 text-sm font-medium text-neutral-700 transition hover:border-neutral-300 hover:bg-neutral-50 disabled:opacity-50"
    >
      {busy ? "Refreshing…" : "Try again"}
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Feed                                                                */
/* ------------------------------------------------------------------ */

function ContentCard({
  item,
  bookmarked,
  onToggleBookmark,
}: {
  item: ContentItem;
  bookmarked: boolean;
  onToggleBookmark: (item: ContentItem) => void;
}) {
  return (
    <article className="group flex flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm transition hover:border-neutral-300 hover:shadow-md">
      {item.thumbnailUrl && (
        // Thumbnails come only from approved YouTube hosts (checked when the item is read).
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={item.thumbnailUrl}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          className="aspect-video w-full bg-neutral-100 object-cover"
        />
      )}

      <div className="flex flex-1 flex-col p-5">
        <div className="flex items-start justify-between gap-3">
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ring-1 ${TYPE_BADGE_CLASSES[item.type]}`}
          >
            {item.type}
          </span>
          <button
            type="button"
            onClick={() => onToggleBookmark(item)}
            aria-pressed={bookmarked}
            aria-label={bookmarked ? `Remove ${item.title} from saved` : `Save ${item.title}`}
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition ${
              bookmarked
                ? "bg-neutral-900 text-white shadow-sm"
                : "text-neutral-400 hover:bg-neutral-100 hover:text-neutral-900"
            }`}
          >
            <Icon className="h-4 w-4" filled={bookmarked}>
              {BOOKMARK_PATH}
            </Icon>
          </button>
        </div>

        <h3 className="mt-4 text-base font-semibold leading-snug tracking-tight text-neutral-900">
          {item.title}
        </h3>
        <p className="mt-2 text-sm leading-relaxed text-neutral-500">{item.description}</p>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-neutral-100 pt-4">
          <div className="min-w-0 text-xs text-neutral-500">
            <span className="font-medium text-neutral-700">{item.sourceName}</span>
            {item.publishedAt && (
              <>
                <span className="mx-1.5 text-neutral-300">·</span>
                <time dateTime={item.publishedAt}>{formatDate(item.publishedAt)}</time>
              </>
            )}
          </div>
          <a
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 transition hover:text-indigo-800"
          >
            {item.type === "Videos" ? "Watch on YouTube" : "Open original"}
            <Icon className="h-3.5 w-3.5">
              <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
            </Icon>
          </a>
        </div>
      </div>
    </article>
  );
}

function FeedView({
  eyebrow,
  title,
  description,
  items,
  bookmarkedIds,
  onToggleBookmark,
  isSavedView,
  hero,
  feed,
}: {
  eyebrow: string;
  title: string;
  description: string;
  items: ContentItem[];
  bookmarkedIds: string[];
  onToggleBookmark: (item: ContentItem) => void;
  isSavedView: boolean;
  /** Optional content shown above the heading (used for the My Feed globe). */
  hero?: ReactNode;
  /** Live-source status for feed views. Null on the Saved view. */
  feed: FeedStatus | null;
}) {
  const [activeTab, setActiveTab] = useState<FilterTab>("All");
  const [query, setQuery] = useState("");

  const normalizedQuery = query.trim().toLowerCase();

  const visibleItems = items.filter((item) => {
    const matchesType = activeTab === "All" || item.type === activeTab;
    if (!matchesType) return false;
    if (!normalizedQuery) return true;
    return [item.title, item.sourceName, item.description].some((field) =>
      field.toLowerCase().includes(normalizedQuery)
    );
  });

  // Live status only counts once hydrated and when demo mode is off.
  const live = feed?.hydrated && !feed.demoMode ? feed : null;
  const busy = live ? live.loading || live.refreshing : false;

  let content: ReactNode;

  if (feed && !feed.hydrated) {
    content = <StateBox title="Loading your feed" text="One moment while Cosmos gets ready." />;
  } else if (live && live.loading && items.length === 0) {
    content = (
      <StateBox title="Loading articles" text="Fetching the latest content from your sources." />
    );
  } else if (live && live.allFailed && items.length === 0) {
    content = (
      <StateBox
        title="We couldn't load your sources"
        text="Check the addresses on the Sources page, then try again."
      >
        <FailureList failures={live.failures} />
        <RetryButton busy={busy} onRetry={live.onRefresh} />
      </StateBox>
    );
  } else if (items.length === 0) {
    content = (
      <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-neutral-300 bg-white px-6 py-16 text-center sm:py-24">
        <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-50 to-violet-50 text-indigo-500 ring-1 ring-indigo-100">
          <Icon className="h-6 w-6">{BOOKMARK_PATH}</Icon>
        </div>
        <h2 className="text-lg font-semibold tracking-tight text-neutral-900">
          {isSavedView
            ? "Nothing saved yet"
            : live
              ? "No content yet"
              : "Your universe starts here"}
        </h2>
        <p className="mt-2 max-w-sm text-sm leading-relaxed text-neutral-500">
          {isSavedView
            ? "Tap the bookmark icon on any item in your feed to save it here for later."
            : live
              ? "Your sources haven't returned any content yet. Try Refresh, or check your Sources."
              : "Content will appear here as you add topics and sources."}
        </p>
      </div>
    );
  } else if (visibleItems.length === 0) {
    content = (
      <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-neutral-300 bg-white px-6 py-14 text-center">
        <h2 className="text-lg font-semibold tracking-tight text-neutral-900">No matches</h2>
        <p className="mt-2 max-w-sm text-sm leading-relaxed text-neutral-500">
          Try a different search term or choose another content type.
        </p>
      </div>
    );
  } else {
    content = (
      <>
        {live && live.failures.length > 0 && (
          <div className="mb-4 rounded-2xl border border-neutral-200 bg-white px-4 py-3 text-xs text-neutral-500">
            <p className="font-medium text-neutral-700">Some sources couldn&apos;t be loaded:</p>
            <FailureList failures={live.failures} />
          </div>
        )}
        <p className="mb-4 text-sm font-medium text-neutral-500">
          {visibleItems.length} {visibleItems.length === 1 ? "item" : "items"}
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          {visibleItems.map((item) => (
            <ContentCard
              key={item.id}
              item={item}
              bookmarked={bookmarkedIds.includes(item.id)}
              onToggleBookmark={onToggleBookmark}
            />
          ))}
        </div>
      </>
    );
  }

  return (
    <>
      {/* Optional hero (globe), centred above the heading */}
      {hero}

      {/* Heading */}
      <section>
        <p className="text-xs font-medium uppercase tracking-[0.18em] text-indigo-600">{eyebrow}</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-neutral-900 sm:text-4xl">
          {title}
        </h1>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-neutral-500">{description}</p>
        {feed?.demoMode && <DemoBadge />}
        {live && (
          <LiveBadge sourceCount={live.sourceCount} busy={busy} onRefresh={live.onRefresh} />
        )}
      </section>

      {/* Search */}
      <div className="relative mt-8">
        <Icon className="pointer-events-none absolute left-4 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-neutral-400">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </Icon>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search by title, source, or description"
          aria-label="Search Cosmos"
          className="w-full rounded-2xl border border-neutral-200 bg-white py-3.5 pl-11 pr-4 text-sm text-neutral-900 shadow-sm placeholder:text-neutral-400 transition focus:border-indigo-300 focus:outline-none focus:ring-4 focus:ring-indigo-100"
        />
      </div>

      {/* Filter tabs */}
      <div className="mt-6 -mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
        <div
          role="tablist"
          aria-label="Content filters"
          className="flex w-max items-center gap-1 rounded-full border border-neutral-200 bg-white p-1 shadow-sm sm:w-auto"
        >
          {FILTER_TABS.map((tab) => {
            const isActive = tab === activeTab;
            return (
              <button
                key={tab}
                role="tab"
                type="button"
                aria-selected={isActive}
                onClick={() => setActiveTab(tab)}
                className={`whitespace-nowrap rounded-full px-4 py-1.5 text-sm font-medium transition ${
                  isActive
                    ? "bg-neutral-900 text-white shadow-sm"
                    : "text-neutral-500 hover:text-neutral-900"
                }`}
              >
                {tab}
              </button>
            );
          })}
        </div>
      </div>

      {/* Content */}
      <section className="mt-8">{content}</section>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Topics page                                                         */
/* ------------------------------------------------------------------ */

function TopicsView({
  topics,
  onAdd,
  onRemove,
}: {
  topics: string[];
  onAdd: (topic: string) => string | null;
  onRemove: (topic: string) => void;
}) {
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const result = onAdd(input);
    if (result) {
      setError(result);
      return;
    }
    setInput("");
    setError(null);
  };

  return (
    <>
      <section>
        <p className="text-xs font-medium uppercase tracking-[0.18em] text-indigo-600">Topics</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-neutral-900 sm:text-4xl">
          Your Topics
        </h1>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-neutral-500">
          Topics shape your content feed. Add the subjects you care about, and Cosmos will use
          them to choose the articles, videos, discussions, and research you see.
        </p>
      </section>

      <form onSubmit={handleSubmit} className="mt-8" noValidate>
        <label htmlFor="topic-input" className="sr-only">
          Enter a topic
        </label>
        <div className="flex flex-col gap-3 sm:flex-row">
          <input
            id="topic-input"
            type="text"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              if (error) setError(null);
            }}
            placeholder="e.g. Artificial Intelligence, Climate Science"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "topic-error" : undefined}
            className={`w-full flex-1 rounded-2xl border bg-white px-4 py-3.5 text-sm text-neutral-900 shadow-sm placeholder:text-neutral-400 transition focus:outline-none focus:ring-4 ${
              error
                ? "border-red-300 focus:border-red-400 focus:ring-red-100"
                : "border-neutral-200 focus:border-indigo-300 focus:ring-indigo-100"
            }`}
          />
          <button
            type="submit"
            className="rounded-2xl bg-neutral-900 px-6 py-3.5 text-sm font-medium text-white shadow-sm transition hover:bg-neutral-800 active:scale-[0.98] sm:shrink-0"
          >
            Add Topic
          </button>
        </div>
        {error && (
          <p id="topic-error" role="alert" className="mt-2 text-sm text-red-600">
            {error}
          </p>
        )}
      </form>

      <section className="mt-10">
        {topics.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-neutral-300 bg-white px-6 py-14 text-center">
            <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-50 to-violet-50 text-indigo-500 ring-1 ring-indigo-100">
              <Icon className="h-6 w-6">
                <path d="M12 5v14M5 12h14" />
              </Icon>
            </div>
            <h2 className="text-lg font-semibold tracking-tight text-neutral-900">No topics yet</h2>
            <p className="mt-2 max-w-sm text-sm leading-relaxed text-neutral-500">
              Add your first topic above, such as &ldquo;Design&rdquo; or &ldquo;Space
              Exploration&rdquo;, to start shaping your feed.
            </p>
          </div>
        ) : (
          <>
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-medium text-neutral-500">
                {topics.length} {topics.length === 1 ? "topic" : "topics"} followed
              </h2>
            </div>
            <ul className="flex flex-wrap gap-3">
              {topics.map((topic) => (
                <li
                  key={topic}
                  className="group flex max-w-full items-center gap-2 rounded-full border border-neutral-200 bg-white py-2 pl-3 pr-2 text-sm font-medium text-neutral-800 shadow-sm transition hover:border-neutral-300"
                >
                  <span className="h-2 w-2 shrink-0 rounded-full bg-gradient-to-br from-indigo-500 to-violet-600" />
                  <span className="truncate">{topic}</span>
                  <button
                    type="button"
                    onClick={() => onRemove(topic)}
                    aria-label={`Remove topic ${topic}`}
                    className="ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-neutral-400 transition hover:bg-neutral-100 hover:text-neutral-900"
                  >
                    <Icon className="h-3.5 w-3.5">
                      <path d="M6 6l12 12M18 6 6 18" />
                    </Icon>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Sources page                                                        */
/* ------------------------------------------------------------------ */

function SourcesView({
  sources,
  onAdd,
  onRemove,
  onToggle,
}: {
  sources: Source[];
  onAdd: (input: { name: string; url: string; type: SourceType }) => string | null;
  onRemove: (id: string) => void;
  onToggle: (id: string) => void;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [type, setType] = useState<SourceType>("RSS Feed");
  const [error, setError] = useState<string | null>(null);

  const isYouTube = type === "YouTube";

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const result = onAdd({ name, url, type });
    if (result) {
      setError(result);
      return;
    }
    setName("");
    setUrl("");
    setType("RSS Feed");
    setError(null);
  };

  const inputClass = (hasError: boolean) =>
    `w-full rounded-2xl border bg-white px-4 py-3.5 text-sm text-neutral-900 shadow-sm placeholder:text-neutral-400 transition focus:outline-none focus:ring-4 ${
      hasError
        ? "border-red-300 focus:border-red-400 focus:ring-red-100"
        : "border-neutral-200 focus:border-indigo-300 focus:ring-indigo-100"
    }`;

  return (
    <>
      <section>
        <p className="text-xs font-medium uppercase tracking-[0.18em] text-indigo-600">Sources</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-neutral-900 sm:text-4xl">
          Your Sources
        </h1>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-neutral-500">
          Sources are where your content comes from. Add the feeds, sites, channels, and
          communities you trust, then turn any of them on or off at any time.
        </p>
      </section>

      <form
        onSubmit={handleSubmit}
        className="mt-8 rounded-3xl border border-neutral-200 bg-white p-5 shadow-sm sm:p-6"
        noValidate
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="source-name" className="mb-2 block text-xs font-medium text-neutral-600">
              Name
            </label>
            <input
              id="source-name"
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
              placeholder="e.g. Nature News"
              maxLength={MAX_SOURCE_NAME_LENGTH}
              className={inputClass(Boolean(error))}
            />
          </div>

          <div>
            <label htmlFor="source-type" className="mb-2 block text-xs font-medium text-neutral-600">
              Type
            </label>
            <select
              id="source-type"
              value={type}
              onChange={(e) => {
                setType(e.target.value as SourceType);
                if (error) setError(null);
              }}
              className={`${inputClass(false)} appearance-none bg-[url('data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22%23737373%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22><path d=%22m6 9 6 6 6-6%22/></svg>')] bg-[length:1rem] bg-[right_1rem_center] bg-no-repeat pr-10`}
            >
              {SOURCE_TYPES.map((option) => (
                <option
                  key={option}
                  value={option}
                  disabled={!SUPPORTED_SOURCE_TYPES.has(option)}
                >
                  {SUPPORTED_SOURCE_TYPES.has(option) ? option : `${option} (${COMING_SOON_LABEL})`}
                </option>
              ))}
            </select>
          </div>

          <div className="sm:col-span-2">
            <label htmlFor="source-url" className="mb-2 block text-xs font-medium text-neutral-600">
              {isYouTube ? "Channel ID or channel link" : "URL"}
            </label>
            <input
              id="source-url"
              type={isYouTube ? "text" : "url"}
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                if (error) setError(null);
              }}
              placeholder={
                isYouTube
                  ? "UC… or https://www.youtube.com/channel/UC…"
                  : "https://example.com/feed.xml"
              }
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "source-error" : undefined}
              className={inputClass(Boolean(error))}
            />
            {isYouTube && (
              <p className="mt-2 text-xs text-neutral-500">
                Use the channel&apos;s ID (starts with UC) or its /channel/ link. @handles aren&apos;t
                supported yet.
              </p>
            )}
          </div>
        </div>

        {error && (
          <p id="source-error" role="alert" className="mt-4 text-sm text-red-600">
            {error}
          </p>
        )}

        <div className="mt-5 flex justify-end">
          <button
            type="submit"
            className="w-full rounded-2xl bg-neutral-900 px-6 py-3 text-sm font-medium text-white shadow-sm transition hover:bg-neutral-800 active:scale-[0.98] sm:w-auto"
          >
            Add Source
          </button>
        </div>
      </form>

      <section className="mt-10">
        {sources.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-neutral-300 bg-white px-6 py-14 text-center">
            <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-50 to-violet-50 text-indigo-500 ring-1 ring-indigo-100">
              <Icon className="h-6 w-6">
                <path d="M12 3 3 8l9 5 9-5-9-5z" />
                <path d="m3 13 9 5 9-5" />
              </Icon>
            </div>
            <h2 className="text-lg font-semibold tracking-tight text-neutral-900">No sources yet</h2>
            <p className="mt-2 max-w-sm text-sm leading-relaxed text-neutral-500">
              Add your first source above, such as a blog&apos;s RSS feed or a YouTube channel, to
              start building your universe.
            </p>
          </div>
        ) : (
          <>
            <h2 className="mb-4 text-sm font-medium text-neutral-500">
              {sources.length} {sources.length === 1 ? "source" : "sources"} added ·{" "}
              {sources.filter((s) => s.enabled && SUPPORTED_SOURCE_TYPES.has(s.type)).length} active
            </h2>
            <ul className="flex flex-col gap-3">
              {sources.map((source) => {
                // Sources of unsupported types saved earlier are kept, but shown as inactive.
                const supported = SUPPORTED_SOURCE_TYPES.has(source.type);
                const active = source.enabled && supported;
                return (
                <li
                  key={source.id}
                  className={`flex flex-col gap-3 rounded-2xl border bg-white p-4 shadow-sm transition sm:flex-row sm:items-center sm:gap-4 ${
                    active ? "border-neutral-200" : "border-neutral-200/70 bg-neutral-50/60"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`text-sm font-semibold ${
                          active ? "text-neutral-900" : "text-neutral-400"
                        }`}
                      >
                        {source.name}
                      </span>
                      <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[11px] font-medium text-indigo-600 ring-1 ring-indigo-100">
                        {source.type}
                      </span>
                      {!supported && (
                        <span className="text-[11px] text-neutral-500">{COMING_SOON_LABEL}</span>
                      )}
                    </div>
                    <p className="mt-1 truncate text-xs text-neutral-500" title={source.url}>
                      {source.url}
                    </p>
                  </div>

                  <div className="flex items-center gap-3 sm:shrink-0">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={active}
                      aria-label={`${active ? "Disable" : "Enable"} ${source.name}`}
                      disabled={!supported}
                      onClick={() => onToggle(source.id)}
                      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-4 focus:ring-indigo-100 disabled:cursor-not-allowed ${
                        active ? "bg-neutral-900" : "bg-neutral-200"
                      }`}
                    >
                      <span
                        className={`inline-block h-5 w-5 transform rounded-full bg-white shadow-sm transition-transform ${
                          active ? "translate-x-5" : "translate-x-0.5"
                        }`}
                      />
                    </button>

                    <button
                      type="button"
                      onClick={() => onRemove(source.id)}
                      aria-label={`Remove source ${source.name}`}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-neutral-400 transition hover:bg-neutral-100 hover:text-neutral-900"
                    >
                      <Icon className="h-4 w-4">
                        <path d="M6 6l12 12M18 6 6 18" />
                      </Icon>
                    </button>
                  </div>
                </li>
                );
              })}
            </ul>
          </>
        )}
      </section>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* App shell                                                           */
/* ------------------------------------------------------------------ */

/** Claims a new request ID for a fetch run. Any older run then sees a mismatch and stops. */
function requestIdRefBump(ref: { current: number }): void {
  ref.current += 1;
}

export default function Home() {
  const [activeNav, setActiveNav] = useState<NavItem>("My Feed");
  const [mobileOpen, setMobileOpen] = useState(false);
  const [topics, setTopics] = useState<string[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [bookmarkIds, setBookmarkIds] = useState<string[]>([]);
  const [savedSnapshots, setSavedSnapshots] = useState<ContentItem[]>([]);
  const [feedStates, setFeedStates] = useState<Record<string, StoredFeedState>>({});
  const [rssRefreshing, setRssRefreshing] = useState(false);
  const [youTubeRefreshing, setYouTubeRefreshing] = useState(false);
  // Incremented by each manual Refresh. The fetch effects restart only when this
  // changes, never when some other flag is reset.
  const [refreshId, setRefreshId] = useState(0);
  const [hydrated, setHydrated] = useState(false);

  // Separate request-ID guards for each fetch path, so an RSS run never cancels a
  // YouTube run, and an older run of either kind can never overwrite newer results.
  const rssRequestIdRef = useRef(0);
  const youTubeRequestIdRef = useRef(0);

  // Per-source record of the refresh ID whose forced request was actually applied.
  // Keys combine the source ID with its current URL or channel ID, so a changed
  // source is treated as new. An entry is written only after a forced response
  // returns without being aborted, so an aborted forced request is retried.
  const rssForcedDoneRef = useRef<Map<string, number>>(new Map());
  const youTubeForcedDoneRef = useRef<Map<string, number>>(new Map());

  // Load saved data after hydration, in the browser only.
  useEffect(() => {
    setTopics(loadStoredTopics());
    setSources(loadStoredSources());
    setBookmarkIds(loadStoredBookmarks());
    setSavedSnapshots(loadStoredSavedItems());
    setHydrated(true);
  }, []);

  // Save only after the initial load, so the empty starting state never overwrites saved data.
  useEffect(() => {
    if (!hydrated) return;
    saveStoredTopics(topics);
  }, [topics, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    saveStoredSources(sources);
  }, [sources, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    saveStoredBookmarks(bookmarkIds);
  }, [bookmarkIds, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    saveStoredSavedItems(savedSnapshots);
  }, [savedSnapshots, hydrated]);

  // Enabled sources by type. Each key changes only when its own sources change,
  // so unrelated state changes never refetch feeds.
  const rssSources = sources.filter((s) => s.type === "RSS Feed" && s.enabled);
  const youTubeSources = sources.filter((s) => s.type === "YouTube" && s.enabled);
  const rssKey = JSON.stringify(rssSources.map((s) => ({ id: s.id, url: s.url, name: s.name })));
  const youTubeKey = JSON.stringify(
    youTubeSources.map((s) => ({ id: s.id, channelId: channelIdFromUrl(s.url) ?? "", name: s.name }))
  );

  // Fetch every enabled RSS source on load, when the set changes, and on Refresh.
  useEffect(() => {
    if (!hydrated) return;

    requestIdRefBump(rssRequestIdRef);
    const requestId = rssRequestIdRef.current;
    const isCurrentRun = () => rssRequestIdRef.current === requestId;

    const targets = JSON.parse(rssKey) as RssTarget[];
    if (targets.length === 0) {
      setRssRefreshing(false);
      return;
    }

    const controller = new AbortController();
    setRssRefreshing(true);

    Promise.all(
      targets.map(async (target) => {
        // Each source is forced at most once per refresh ID. A source whose forced
        // request was aborted has no record, so the replacement run retries it.
        const trackKey = `${target.id}\n${target.url}`;
        const force = refreshId > 0 && rssForcedDoneRef.current.get(trackKey) !== refreshId;

        const state = await fetchRssFeed(target, force, controller.signal);
        if (!state || controller.signal.aborted || !isCurrentRun()) return;

        if (force) rssForcedDoneRef.current.set(trackKey, refreshId);
        setFeedStates((prev) => ({
          ...prev,
          [target.id]: { url: target.url, name: target.name, state },
        }));

        // Some item ids have changed, so items saved under a previous id move to the current one.
        if (state.status === "ok") {
          const idMap = legacyIdMap(state.items);
          setBookmarkIds((prev) => migrateBookmarkIds(prev, idMap));
          setSavedSnapshots((prev) => migrateSavedItems(prev, idMap));
        }
      })
    ).then(() => {
      if (!controller.signal.aborted && isCurrentRun()) setRssRefreshing(false);
    });

    return () => controller.abort();
  }, [hydrated, rssKey, refreshId]);

  // Fetch every enabled YouTube channel on load, when the set changes, and on Refresh.
  useEffect(() => {
    if (!hydrated) return;

    requestIdRefBump(youTubeRequestIdRef);
    const requestId = youTubeRequestIdRef.current;
    const isCurrentRun = () => youTubeRequestIdRef.current === requestId;

    const targets = JSON.parse(youTubeKey) as YouTubeTarget[];
    const usable = targets.filter((t) => CHANNEL_ID_PATTERN.test(t.channelId));
    if (usable.length === 0) {
      setYouTubeRefreshing(false);
      return;
    }

    const controller = new AbortController();
    setYouTubeRefreshing(true);

    Promise.all(
      usable.map(async (target) => {
        // Same per-source rule as RSS, tracked independently.
        const trackKey = `${target.id}\n${target.channelId}`;
        const force = refreshId > 0 && youTubeForcedDoneRef.current.get(trackKey) !== refreshId;

        const state = await fetchYouTubeChannel(target, force, controller.signal);
        if (!state || controller.signal.aborted || !isCurrentRun()) return;

        if (force) youTubeForcedDoneRef.current.set(trackKey, refreshId);
        setFeedStates((prev) => ({
          ...prev,
          [target.id]: {
            url: `https://www.youtube.com/channel/${target.channelId}`,
            name: target.name,
            state,
          },
        }));
      })
    ).then(() => {
      if (!controller.signal.aborted && isCurrentRun()) setYouTubeRefreshing(false);
    });

    return () => controller.abort();
  }, [hydrated, youTubeKey, refreshId]);

  const refreshFeeds = () => {
    setRefreshId((id) => id + 1);
  };

  /**
   * The stored result for a source, only if it was fetched for the source's
   * current URL and name. An older result for a changed source is ignored.
   */
  const stateFor = (source: Source): SourceFeedState | undefined => {
    const stored = feedStates[source.id];
    if (!stored) return undefined;
    if (stored.url !== source.url || stored.name !== source.name) return undefined;
    return stored.state;
  };

  const handleNavSelect = (item: NavItem) => {
    setActiveNav(item);
    setMobileOpen(false);
  };

  const addTopic = (raw: string): string | null => {
    const name = raw.trim().replace(/\s+/g, " ");
    if (!name) {
      return "Please enter a topic name.";
    }
    const exists = topics.some((t) => t.toLowerCase() === name.toLowerCase());
    if (exists) {
      return `"${name}" is already in your topics.`;
    }
    setTopics((prev) => [...prev, name]);
    return null;
  };

  const removeTopic = (topic: string) => {
    setTopics((prev) => prev.filter((t) => t !== topic));
  };

  const addSource = (input: { name: string; url: string; type: SourceType }): string | null => {
    const name = input.name.trim().replace(/\s+/g, " ");
    if (!name) {
      return "Please enter a name for this source.";
    }
    if (name.length > MAX_SOURCE_NAME_LENGTH) {
      return `Names must be ${MAX_SOURCE_NAME_LENGTH} characters or fewer.`;
    }
    if (!SUPPORTED_SOURCE_TYPES.has(input.type)) {
      return `${input.type} sources are coming soon.`;
    }
    if (!input.url.trim()) {
      return input.type === "YouTube"
        ? "Please enter a channel ID or channel link."
        : "Please enter a URL for this source.";
    }

    let safeUrl: string | null;
    if (input.type === "YouTube") {
      safeUrl = toYouTubeChannelUrl(input.url);
      if (!safeUrl) {
        return "Enter a channel ID (starting with UC) or a youtube.com/channel/ link. @handles aren't supported yet.";
      }
    } else {
      safeUrl = normalizeUrl(input.url);
      if (!safeUrl) {
        return "Please enter a valid http or https URL.";
      }
    }

    const key = urlKey(safeUrl);
    if (sources.some((s) => urlKey(s.url) === key)) {
      return "This URL has already been added.";
    }
    setSources((prev) => [
      ...prev,
      { id: createId(), name, url: safeUrl, type: input.type, enabled: true },
    ]);
    return null;
  };

  const removeSource = (id: string) => {
    setSources((prev) => prev.filter((s) => s.id !== id));
  };

  const toggleSource = (id: string) => {
    setSources((prev) => prev.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)));
  };

  /**
   * Saves or unsaves an item. The id list and the snapshot list change together,
   * so a bookmark always has its snapshot. Snapshots keep saved items visible
   * even after they leave the feed or their source goes offline.
   */
  const toggleBookmark = (item: ContentItem) => {
    const isSaved = bookmarkIds.includes(item.id);

    if (isSaved) {
      setBookmarkIds((prev) => prev.filter((id) => id !== item.id));
      setSavedSnapshots((prev) => prev.filter((saved) => saved.id !== item.id));
      return;
    }

    setBookmarkIds((prev) => [...prev.filter((id) => id !== item.id), item.id].slice(-MAX_SAVED));
    setSavedSnapshots((prev) =>
      [...prev.filter((saved) => saved.id !== item.id), item].slice(-MAX_SAVED)
    );
  };

  // Enabled RSS and YouTube sources together.
  const liveSources = [...rssSources, ...youTubeSources];

  // Demo content only when no RSS or YouTube source is enabled. Before hydration,
  // nothing is decided yet.
  const demoMode = hydrated && liveSources.length === 0;

  // Live items from every enabled source that loaded: de-duplicated and newest first.
  const liveItems: ContentItem[] = [];
  const seenLiveIds = new Set<string>();
  for (const source of liveSources) {
    const state = stateFor(source);
    if (state?.status !== "ok") continue;
    for (const item of state.items) {
      if (seenLiveIds.has(item.id)) continue;
      seenLiveIds.add(item.id);
      liveItems.push(item);
    }
  }
  liveItems.sort((a, b) => publishedTime(b) - publishedTime(a));

  const displayItems = demoMode ? FEED_ITEMS : liveItems;

  const failures = liveSources.flatMap((source) => {
    const state = stateFor(source);
    return state?.status === "error" ? [{ name: source.name, message: state.message }] : [];
  });

  const feedStatus: FeedStatus = {
    hydrated,
    demoMode,
    loading: hydrated && !demoMode && liveSources.some((s) => !stateFor(s)),
    refreshing: rssRefreshing || youTubeRefreshing,
    allFailed: liveSources.length > 0 && failures.length === liveSources.length,
    sourceCount: liveSources.length,
    failures,
    onRefresh: refreshFeeds,
  };

  // Saved items come from snapshots, so they stay visible after an item leaves
  // a feed. Older demo bookmarks without a snapshot fall back to the demo item.
  const snapshotById = new Map(savedSnapshots.map((item) => [item.id, item] as const));
  const savedItems: ContentItem[] = [];
  for (const id of bookmarkIds) {
    const item = snapshotById.get(id) ?? DEMO_BY_ID.get(id);
    if (item) savedItems.push(item);
  }

  const renderMain = () => {
    if (activeNav === "Topics") {
      return <TopicsView topics={topics} onAdd={addTopic} onRemove={removeTopic} />;
    }
    if (activeNav === "Sources") {
      return (
        <SourcesView
          sources={sources}
          onAdd={addSource}
          onRemove={removeSource}
          onToggle={toggleSource}
        />
      );
    }

    if (activeNav === "Saved") {
      return (
        <FeedView
          key="Saved"
          eyebrow="Saved"
          title="Saved Items"
          description="Everything you bookmark from your feed appears here, ready when you need it."
          items={savedItems}
          bookmarkedIds={bookmarkIds}
          onToggleBookmark={toggleBookmark}
          isSavedView
          feed={null}
        />
      );
    }

    return (
      <FeedView
        key={activeNav}
        eyebrow={activeNav}
        title="Your Universe"
        description="Welcome to Cosmos. A calm, focused place to discover articles, videos, discussions, and research that matter to you."
        items={displayItems}
        bookmarkedIds={bookmarkIds}
        onToggleBookmark={toggleBookmark}
        isSavedView={false}
        hero={activeNav === "My Feed" ? <GlobeHero items={displayItems} /> : undefined}
        feed={feedStatus}
      />
    );
  };

  return (
    <div className="min-h-screen bg-neutral-50 text-neutral-900 antialiased">
      <div className="flex min-h-screen">
        <Sidebar
          active={activeNav}
          onSelect={handleNavSelect}
          open={mobileOpen}
          onClose={() => setMobileOpen(false)}
        />

        <div className="flex min-w-0 flex-1 flex-col">
          {/* Mobile top bar */}
          <header className="sticky top-0 z-20 flex items-center justify-between border-b border-neutral-200/80 bg-white/80 px-4 py-3 backdrop-blur lg:hidden">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              aria-label="Open menu"
              className="rounded-lg p-1.5 text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900"
            >
              <Icon className="h-5 w-5">
                <path d="M4 7h16M4 12h16M4 17h16" />
              </Icon>
            </button>
            <Logo />
            <div className="h-8 w-8" />
          </header>

          <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 sm:px-6 sm:py-12 lg:px-10">
            {renderMain()}
          </main>
        </div>
      </div>
    </div>
  );
}