// app/api/feed/route.ts
//
// GET /api/feed?url=<feed address>&name=<optional fallback name>&refresh=1
//
// Fetches an RSS, RSS 1.0, or Atom feed on the server, parses it, and returns JSON.
// Successful results are cached in memory for 10 minutes. Failures are never cached.
//
// SERVER-ONLY. This route imports lib/feeds/security.ts and lib/feeds/parse.ts,
// which use Node.js built-in modules. Never import it from client code.
//
// SECURITY STATUS: NOT READY FOR UNRESTRICTED PUBLIC DEPLOYMENT.
// This route makes outbound requests on the server's behalf. lib/feeds/security.ts
// blocks private and local addresses and validates every redirect, but it documents
// a DNS-rebinding limitation: built-in fetch() resolves the hostname again after the
// check. This route also does not yet provide authentication, rate limiting, or a
// complete DNS-rebinding defence. Do not expose it publicly until those are in place.
//
// CACHE
// - Keyed by (feed URL, fallback name). Successes only, for 10 minutes.
// - At most 200 entries. Expired entries are removed first, then the least recently used.
// - refresh=1 skips the cache read. A successful refreshed result is still stored.
// - The cache is per server instance. On serverless hosts it is best-effort only.

import { NextResponse } from "next/server";
import { fetchFeedSafely } from "@/lib/feeds/security";
import { parseFeed } from "@/lib/feeds/parse";
import type { ContentItem, FeedErrorCode } from "@/lib/feeds/types";

// security.ts and parse.ts use node:dns, node:net and node:crypto, so this must run on Node.js.

// Never prerender or statically cache this route.


/* ------------------------------------------------------------------ */
/* Limits and response shapes                                          */
/* ------------------------------------------------------------------ */

const MAX_URL_LENGTH = 2048;
const MAX_NAME_LENGTH = 120;

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;
const BROWSER_MAX_AGE_SECONDS = 300;

const GENERIC_ERROR_MESSAGE = "Cosmos couldn't load this feed.";
const INVALID_URL_MESSAGE = "Please provide a valid feed address.";

type FeedSuccessBody = {
  ok: true;
  feedUrl: string;
  sourceName: string;
  items: ContentItem[];
  fetchedAt: string;
};

type FeedErrorBody = {
  ok: false;
  feedUrl: string | null;
  errorCode: FeedErrorCode;
  message: string;
  fetchedAt: string;
};

/* ------------------------------------------------------------------ */
/* Bounded in-memory LRU cache                                         */
/* ------------------------------------------------------------------ */

type CacheEntry = {
  expiresAt: number;
  body: FeedSuccessBody;
};

/**
 * A Map keeps insertion order. Reading an entry moves it to the end, so the
 * first key is always the least recently used one.
 */
const cache = new Map<string, CacheEntry>();

function removeExpiredEntries(now: number): void {
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
}

function cacheGet(key: string): FeedSuccessBody | null {
  const entry = cache.get(key);
  if (!entry) return null;

  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }

  // Mark as most recently used.
  cache.delete(key);
  cache.set(key, entry);
  return entry.body;
}

function cacheSet(key: string, body: FeedSuccessBody): void {
  const now = Date.now();
  cache.delete(key);
  removeExpiredEntries(now);

  // Still full after removing expired entries: evict least recently used.
  while (cache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }

  cache.set(key, { expiresAt: now + CACHE_TTL_MS, body });
}

/* ------------------------------------------------------------------ */
/* Input validation                                                    */
/* ------------------------------------------------------------------ */

/**
 * Shape check only. The full safety checks (credentials, private addresses,
 * redirects) happen inside fetchFeedSafely.
 */
function looksLikeFeedUrl(raw: string): boolean {
  if (!raw || raw.length > MAX_URL_LENGTH) return false;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    return url.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * Display text only: control characters are removed, whitespace is collapsed,
 * and the length is capped. It is never used for fetching, caching keys beyond
 * the display, or security decisions.
 */
function cleanName(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

/* ------------------------------------------------------------------ */
/* Responses                                                           */
/* ------------------------------------------------------------------ */

function statusForErrorCode(code: FeedErrorCode): number {
  switch (code) {
    case "invalid_url":
      return 400;
    case "blocked":
      return 403;
    case "timeout":
      return 504;
    case "too_large":
      return 413;
    case "bad_content_type":
      return 415;
    case "http_error":
    case "parse_failed":
      return 502;
    default:
      return 500;
  }
}

function errorResponse(
  feedUrl: string | null,
  errorCode: FeedErrorCode,
  message: string
): NextResponse<FeedErrorBody> {
  const body: FeedErrorBody = {
    ok: false,
    feedUrl,
    errorCode,
    message,
    fetchedAt: new Date().toISOString(),
  };

  return NextResponse.json(body, {
    status: statusForErrorCode(errorCode),
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function successResponse(
  body: FeedSuccessBody,
  refresh: boolean
): NextResponse<FeedSuccessBody> {
  return NextResponse.json(body, {
    status: 200,
    headers: {
      "Cache-Control": refresh ? "no-store" : `private, max-age=${BROWSER_MAX_AGE_SECONDS}`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/* ------------------------------------------------------------------ */
/* GET handler                                                         */
/* ------------------------------------------------------------------ */

export async function GET(
  request: Request
): Promise<NextResponse<FeedSuccessBody | FeedErrorBody>> {
  try {
    const params = new URL(request.url).searchParams;

    // Exactly one url parameter is required.
    const urlValues = params.getAll("url");
    if (urlValues.length !== 1) {
      return errorResponse(null, "invalid_url", "Please provide exactly one feed address.");
    }

    const feedUrl = urlValues[0].trim();
    if (!looksLikeFeedUrl(feedUrl)) {
      return errorResponse(null, "invalid_url", INVALID_URL_MESSAGE);
    }

    // Accept "name" or "sourceName" as the display fallback, but at most one value in total.
    const nameValues = [...params.getAll("name"), ...params.getAll("sourceName")];
    if (nameValues.length > 1) {
      return errorResponse(feedUrl, "invalid_url", "Please provide at most one source name.");
    }
    const fallbackName = cleanName(nameValues[0] ?? "");

    const refresh = params.get("refresh") === "1";
    const cacheKey = `${feedUrl}\n${fallbackName}`;

    if (!refresh) {
      const cached = cacheGet(cacheKey);
      if (cached) return successResponse(cached, false);
    }

    // All network access goes through the safe fetcher.
    const fetched = await fetchFeedSafely(feedUrl);
    if (!fetched.ok) {
      return errorResponse(feedUrl, fetched.errorCode, fetched.message);
    }

    const parsed = parseFeed({
      xml: fetched.body,
      feedUrl,
      baseUrl: fetched.finalUrl,
      fallbackSourceName: fallbackName,
    });
    if (!parsed.ok) {
      return errorResponse(feedUrl, parsed.errorCode, parsed.message);
    }

    const body: FeedSuccessBody = {
      ok: true,
      feedUrl,
      sourceName: parsed.sourceName,
      items: parsed.items,
      fetchedAt: new Date().toISOString(),
    };

    // Only successful results are cached.
    cacheSet(cacheKey, body);
    return successResponse(body, refresh);
  } catch (error) {
    // Log only the error name on the server. The client gets a generic message.
    console.error(
      "GET /api/feed failed:",
      error instanceof Error ? error.name : "unknown error"
    );
    return errorResponse(null, "unknown", GENERIC_ERROR_MESSAGE);
  }
}

/* ------------------------------------------------------------------ */
/* Other methods are refused                                           */
/* ------------------------------------------------------------------ */

function methodNotAllowed(): NextResponse {
  return NextResponse.json(
    { ok: false, message: "Method not allowed." },
    {
      status: 405,
      headers: {
        Allow: "GET",
        "Cache-Control": "no-store",
      },
    }
  );
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;