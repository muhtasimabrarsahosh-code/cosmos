// lib/youtube/normalize.ts
//
// Pure helpers for YouTube data: channel and video ID validation, plain-text
// cleaning, and conversion of a YouTube video record into a ContentItem.
//
// No network calls, no API keys, no browser APIs. Server-only, because it uses
// node:crypto for stable IDs.

import { createHash } from "node:crypto";
import type { ContentItem } from "@/lib/feeds/types";

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

const DESCRIPTION_LIMIT = 280;
const TITLE_LIMIT = 200;
const CHANNEL_TITLE_LIMIT = 120;
const MAX_URL_LENGTH = 2048;
const MAX_DATE_LENGTH = 64;

/** Channel IDs: "UC" followed by exactly 22 letters, digits, hyphens, or underscores. */
const CHANNEL_ID_PATTERN = /^UC[A-Za-z0-9_-]{22}$/;

/** Video IDs: exactly 11 characters from the same character set. */
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

/** The only hosts that may supply thumbnail images. */
const THUMBNAIL_HOSTS: ReadonlySet<string> = new Set(["i.ytimg.com", "yt3.ggpht.com"]);

/** Named HTML entities that commonly appear in YouTube text. */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  ldquo: "“",
  rdquo: "”",
};

/* ------------------------------------------------------------------ */
/* Input shape                                                         */
/* ------------------------------------------------------------------ */

/**
 * The fields read from a YouTube video record. Every field is typed `unknown`,
 * because the API response is untrusted and any field may be missing or wrong.
 */
export type YouTubeVideoInput = {
  videoId?: unknown;
  channelTitle?: unknown;
  title?: unknown;
  description?: unknown;
  publishedAt?: unknown;
  thumbnailUrl?: unknown;
};

/* ------------------------------------------------------------------ */
/* Channel IDs                                                         */
/* ------------------------------------------------------------------ */

/** True only for a well-formed YouTube channel ID. */
export function isValidChannelId(value: unknown): value is string {
  return typeof value === "string" && CHANNEL_ID_PATTERN.test(value);
}

/** Returns the trimmed channel ID if it is valid, otherwise null. */
export function parseChannelId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return isValidChannelId(trimmed) ? trimmed : null;
}

/* ------------------------------------------------------------------ */
/* Text cleaning                                                       */
/* ------------------------------------------------------------------ */

/**
 * Decodes HTML entities in a single pass, so "&amp;lt;" becomes "&lt;" and is
 * never decoded a second time. Invalid code points are removed.
 */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const isHex = body[1] === "x" || body[1] === "X";
      const code = isHex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
      if (code >= 0xd800 && code <= 0xdfff) return "";
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/**
 * Removes HTML comments and tags. Repeated until stable, so a fragment such as
 * "<scr<b>ipt>" can't rebuild a tag after one pass.
 */
function removeTags(input: string): string {
  let text = input.replace(/<!--[\s\S]*?-->/g, " ");
  let previous: string;
  do {
    previous = text;
    text = text.replace(/<\/?[a-zA-Z][^<>]*>/g, " ");
  } while (text !== previous);
  return text;
}

/**
 * Converts text to plain text:
 * 1. Remove tags.
 * 2. Decode entities once.
 * 3. Remove any tags that the decoding revealed, such as escaped markup.
 * 4. Collapse whitespace and trim.
 * 5. Cut to the limit at a word boundary where possible, adding an ellipsis.
 *
 * The result, including the ellipsis, never exceeds `limit`.
 */
export function toPlainText(input: string, limit: number): string {
  const withoutTags = removeTags(input);
  const decoded = decodeEntities(withoutTags);
  const withoutRevealedTags = removeTags(decoded);
  const normalized = withoutRevealedTags.replace(/\s+/g, " ").trim();

  if (normalized.length <= limit) return normalized;

  const cut = normalized.slice(0, limit - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace > limit * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base.replace(/[\s.,;:!?-]+$/, "")}…`;
}

/* ------------------------------------------------------------------ */
/* Dates, URLs, and IDs                                                */
/* ------------------------------------------------------------------ */

/** Returns a normalised ISO 8601 string if the value is a valid date, otherwise null. */
function toIsoDate(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_DATE_LENGTH) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Returns the trimmed video ID if it has the expected shape, otherwise null. */
function parseVideoId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return VIDEO_ID_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Accepts a thumbnail only if it is an HTTPS URL on an approved YouTube image host,
 * with no credentials and no explicit port. Anything else is dropped.
 */
function toSafeThumbnailUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return undefined;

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

/** Builds the canonical watch URL from a validated video ID. */
function canonicalWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/** A stable item ID derived only from the video ID, so the same video always gets the same ID. */
function stableItemId(videoId: string): string {
  const digest = createHash("sha256").update(`youtube:${videoId}`).digest("hex");
  return `yt-${digest}`;
}

/* ------------------------------------------------------------------ */
/* Normalisation                                                       */
/* ------------------------------------------------------------------ */

/**
 * Converts a YouTube video record into a ContentItem.
 * Returns null for any malformed or unsafe record (missing or invalid video ID,
 * empty title, or invalid date). Never throws.
 */
export function normalizeYouTubeVideo(input: YouTubeVideoInput): ContentItem | null {
  try {
    const videoId = parseVideoId(input.videoId);
    if (!videoId) return null;

    const title = toPlainText(typeof input.title === "string" ? input.title : "", TITLE_LIMIT);
    if (!title) return null;

    const publishedAt = toIsoDate(input.publishedAt);
    if (!publishedAt) return null;

    const channelTitle = toPlainText(
      typeof input.channelTitle === "string" ? input.channelTitle : "",
      CHANNEL_TITLE_LIMIT
    );

    const description = toPlainText(
      typeof input.description === "string" ? input.description : "",
      DESCRIPTION_LIMIT
    );

    const item: ContentItem = {
      id: stableItemId(videoId),
      title,
      sourceName: channelTitle || "YouTube",
      type: "Videos",
      description,
      publishedAt,
      url: canonicalWatchUrl(videoId),
    };

    const thumbnailUrl = toSafeThumbnailUrl(input.thumbnailUrl);
    if (thumbnailUrl) item.thumbnailUrl = thumbnailUrl;

    return item;
  } catch {
    return null;
  }
}