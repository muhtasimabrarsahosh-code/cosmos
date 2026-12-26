// lib/feeds/types.ts
// Shared types for the RSS integration. Used by the API route, the parser,
// and app/page.tsx, so all three describe data in the same way.

/* ------------------------------------------------------------------ */
/* Content                                                             */
/* ------------------------------------------------------------------ */

/** The content categories shown in the feed filter tabs. */
export const CONTENT_TYPES = ["Articles", "Videos", "Discussions", "Research"] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

/**
 * One item in the feed. Field names match the existing demo items,
 * so real and demo content can be rendered by the same card component.
 */
export type ContentItem = {
  /** Stable id. Real items get a hash of the feed URL and entry guid or link. */
  id: string;
  /** The id this item had before numeric references were decoded. Set only if it differs from id. */
  legacyId?: string;
  title: string;
  /** Name of the feed (or the demo source) the item came from. */
  sourceName: string;
  type: ContentType;
  /** Plain text only. HTML is stripped before it reaches the client. */
  description: string;
  /** ISO 8601 date string, for example "2026-11-27T09:00:00.000Z". Missing if the source gave no valid date. */
  publishedAt?: string;
  /** Original link. Only http(s) URLs are allowed. */
  url: string;
  thumbnailUrl?: string;
};

/* ------------------------------------------------------------------ */
/* Sources                                                             */
/* ------------------------------------------------------------------ */

/** The source types shown in the Sources form. Matches the existing Source type. */
export const SOURCE_TYPES = ["RSS Feed", "Website", "YouTube", "Reddit", "arXiv", "GitHub"] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

/**
 * The part of a saved source that the feed code needs.
 * The full Source type in app/page.tsx has more fields (type and enabled),
 * and it's compatible with this shape, so it can be passed in directly.
 */
export type FeedSource = {
  id: string;
  name: string;
  url: string;
};

/* ------------------------------------------------------------------ */
/* API result (one result per feed URL)                                */
/* ------------------------------------------------------------------ */

/** Reasons a feed can fail. The client can show a helpful message for each. */
export type FeedErrorCode =
  | "invalid_url" // not an http(s) URL, or contains credentials
  | "blocked" // private, local, or otherwise unsafe destination
  | "timeout" // the feed took too long to respond
  | "too_large" // the response exceeded the size limit
  | "bad_content_type" // the response isn't XML, RSS, or Atom
  | "http_error" // the feed responded with an error status
  | "parse_failed" // the response couldn't be read as a feed
  | "unknown"; // anything else

/** Returned when a feed loaded and parsed successfully. */
export type FeedResultOk = {
  ok: true;
  /** The URL that was requested, which the client uses to match results to sources. */
  feedUrl: string;
  /** Feed title, used as the sourceName for each item. */
  feedTitle: string;
  items: ContentItem[];
  /** ISO 8601 time the feed was fetched (or served from the cache). */
  fetchedAt: string;
};

/** Returned when one feed fails. Other feeds still succeed independently. */
export type FeedResultError = {
  ok: false;
  feedUrl: string;
  errorCode: FeedErrorCode;
  /** Short, safe message for display. It never contains internal network details. */
  message: string;
  fetchedAt: string;
};

/** The JSON returned by GET /api/feed?url=... */
export type FeedResult = FeedResultOk | FeedResultError;

/** Maximum number of items kept from a single feed. */
export const MAX_ITEMS_PER_FEED = 20;