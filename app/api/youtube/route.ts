// app/api/youtube/route.ts
//
// GET /api/youtube?channelId=UC...&refresh=1
//
// Returns the 10 most recent uploads for one YouTube channel, normalised to
// ContentItem. Uses the official YouTube Data API v3 only:
//   1. channels.list      (1 quota unit): channel title and uploads playlist ID
//   2. playlistItems.list (1 quota unit): the latest uploads
// search.list is never used (it costs 100 units per call).
//
// SERVER-ONLY. The API key is read from process.env.YOUTUBE_API_KEY and is sent
// only in the upstream request. It is never returned in a response and never
// logged. Upstream URLs and raw upstream errors are never logged either.
//
// SECURITY STATUS: NOT READY FOR UNRESTRICTED PUBLIC DEPLOYMENT.
// Each cache miss costs quota. Without authentication and per-client rate limiting,
// anyone who can reach this endpoint can exhaust the daily quota. Add access control
// and rate limits before public deployment. In Google Cloud, also restrict the API
// key to the YouTube Data API v3.
//
// CACHE (in memory, per server instance; best effort on serverless hosts)
// - Channel info (title and uploads playlist ID): 24 hours.
// - Video results: 10 minutes. refresh=1 skips this read; a successful refresh updates it.
// - Confirmed "channel not found" results: 5 minutes.
// - Transient errors, quota errors, and timeouts are never cached.
// - Every cache is bounded, and the least recently used entry is evicted when full.
//
// CACHE COMPONENTS
// No `dynamic` or other segment config is exported. This route reads request.url,
// so Next.js treats it as dynamic automatically.

import { NextResponse } from "next/server";
import type { ContentItem } from "@/lib/feeds/types";
import { normalizeYouTubeVideo, parseChannelId, toPlainText } from "@/lib/youtube/normalize";

// Uses node:crypto through the normaliser, so this must run on Node.js.


/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

const YOUTUBE_API_BASE = "https://www.googleapis.com/youtube/v3";

/** Total time allowed for all upstream calls in one request. */
const UPSTREAM_TOTAL_TIMEOUT_MS = 8000;
/** Largest upstream response body accepted, in bytes. */
const MAX_UPSTREAM_BYTES = 512 * 1024;
/** Videos returned per channel. */
const MAX_VIDEOS = 10;
const MAX_CHANNEL_TITLE_LENGTH = 120;

const VIDEO_CACHE_TTL_MS = 10 * 60 * 1000;
const VIDEO_CACHE_MAX_ENTRIES = 200;
const CHANNEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CHANNEL_CACHE_MAX_ENTRIES = 500;
const NOT_FOUND_CACHE_TTL_MS = 5 * 60 * 1000;
const NOT_FOUND_CACHE_MAX_ENTRIES = 500;

const BROWSER_MAX_AGE_SECONDS = 300;

/** Uploads playlist IDs begin with "UU" and use the same character set as channel IDs. */
const UPLOADS_ID_PATTERN = /^[A-Za-z0-9_-]{2,64}$/;

/** Titles YouTube shows for videos that were removed or made private. */
const PLACEHOLDER_TITLES: ReadonlySet<string> = new Set(["Deleted video", "Private video"]);

/** Upstream reasons that mean the server's API key is missing, invalid, or blocked. */
const KEY_PROBLEM_REASONS: ReadonlySet<string> = new Set([
  "keyInvalid",
  "keyExpired",
  "accessNotConfigured",
  "ipRefererBlocked",
]);
const QUOTA_REASONS: ReadonlySet<string> = new Set(["quotaExceeded", "dailyLimitExceeded"]);
const RATE_REASONS: ReadonlySet<string> = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);
const NOT_FOUND_REASONS: ReadonlySet<string> = new Set(["channelNotFound", "playlistNotFound"]);

/** The only query parameter names this route accepts. */
const ALLOWED_QUERY_PARAMS: ReadonlySet<string> = new Set(["channelId", "refresh"]);

/* ------------------------------------------------------------------ */
/* Response shapes and error codes                                     */
/* ------------------------------------------------------------------ */

type RouteErrorCode =
  | "invalid_channel"
  | "not_found"
  | "quota_exceeded"
  | "rate_limited"
  | "not_configured"
  | "timeout"
  | "upstream_error"
  | "unknown";

type YouTubeSuccessBody = {
  ok: true;
  channelId: string;
  channelTitle: string;
  items: ContentItem[];
  fetchedAt: string;
};

type YouTubeErrorBody = {
  ok: false;
  channelId: string | null;
  errorCode: RouteErrorCode;
  message: string;
  fetchedAt: string;
};

type ChannelInfo = {
  channelId: string;
  channelTitle: string;
  uploadsPlaylistId: string;
};

const ERROR_STATUS: Record<RouteErrorCode, number> = {
  invalid_channel: 400,
  not_found: 404,
  quota_exceeded: 429,
  rate_limited: 429,
  not_configured: 500,
  timeout: 504,
  upstream_error: 502,
  unknown: 500,
};

const ERROR_MESSAGE: Record<RouteErrorCode, string> = {
  invalid_channel: "Please provide a valid YouTube channel ID.",
  not_found: "This YouTube channel couldn't be found.",
  quota_exceeded: "The daily YouTube quota has been reached. Try again later.",
  rate_limited: "YouTube is receiving too many requests. Try again shortly.",
  not_configured: "YouTube isn't configured on this server.",
  timeout: "YouTube took too long to respond.",
  upstream_error: "YouTube couldn't return videos for this channel right now.",
  unknown: "Cosmos couldn't load this channel.",
};

/**
 * Internal failure. Converted to an error response at the top level. A confirmed
 * "not found" is marked so it can be cached briefly.
 */
class RouteFailure extends Error {
  readonly errorCode: RouteErrorCode;
  readonly confirmedNotFound: boolean;

  constructor(errorCode: RouteErrorCode, confirmedNotFound = false) {
    super(errorCode);
    this.name = "RouteFailure";
    this.errorCode = errorCode;
    this.confirmedNotFound = confirmedNotFound;
  }
}

/* ------------------------------------------------------------------ */
/* Bounded in-memory cache with TTL and LRU eviction                   */
/* ------------------------------------------------------------------ */

class BoundedTtlCache<T> {
  private readonly entries = new Map<string, { expiresAt: number; value: T }>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(maxEntries: number, ttlMs: number) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }

    // Move to the end, so this entry is the most recently used.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    const now = Date.now();
    this.entries.delete(key);

    for (const [existingKey, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(existingKey);
    }

    // Still full: evict the least recently used entry (the first key in insertion order).
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }

    this.entries.set(key, { expiresAt: now + this.ttlMs, value });
  }
}

const videoCache = new BoundedTtlCache<YouTubeSuccessBody>(
  VIDEO_CACHE_MAX_ENTRIES,
  VIDEO_CACHE_TTL_MS
);
const channelCache = new BoundedTtlCache<ChannelInfo>(
  CHANNEL_CACHE_MAX_ENTRIES,
  CHANNEL_CACHE_TTL_MS
);
const notFoundCache = new BoundedTtlCache<true>(
  NOT_FOUND_CACHE_MAX_ENTRIES,
  NOT_FOUND_CACHE_TTL_MS
);

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** Returns the time left before the deadline, or throws a timeout if none is left. */
function timeLeft(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new RouteFailure("timeout");
  return remaining;
}

/**
 * Reads a JSON body with a size limit. The Content-Length header is checked first,
 * then the stream is counted, so a missing or wrong header can't bypass the limit.
 */
async function readJsonLimited(response: Response): Promise<unknown> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPSTREAM_BYTES) {
    throw new RouteFailure("upstream_error");
  }

  if (!response.body) throw new RouteFailure("upstream_error");

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    total += value.byteLength;
    if (total > MAX_UPSTREAM_BYTES) {
      await reader.cancel().catch(() => {});
      throw new RouteFailure("upstream_error");
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return JSON.parse(new TextDecoder("utf-8").decode(bytes));
  } catch {
    throw new RouteFailure("upstream_error");
  }
}

/** Reads the machine-readable reason from a YouTube error body, if there is one. */
function extractReason(body: unknown): string | undefined {
  if (!isRecord(body) || !isRecord(body.error)) return undefined;
  const errors = body.error.errors;
  if (!Array.isArray(errors) || !isRecord(errors[0])) return undefined;
  const reason = errors[0].reason;
  return typeof reason === "string" ? reason : undefined;
}

/** Maps an upstream status and reason to our own error code. The raw reason never reaches the client. */
function mapUpstreamFailure(status: number, reason: string | undefined): RouteErrorCode {
  if (status === 401 || (reason !== undefined && KEY_PROBLEM_REASONS.has(reason))) {
    return "not_configured";
  }
  if (reason !== undefined && QUOTA_REASONS.has(reason)) return "quota_exceeded";
  if (status === 429 || (reason !== undefined && RATE_REASONS.has(reason))) return "rate_limited";
  if (status === 404 || (reason !== undefined && NOT_FOUND_REASONS.has(reason))) return "not_found";
  return "upstream_error";
}

/** Picks the largest thumbnail available. The normaliser still checks its host. */
function pickThumbnail(thumbnails: unknown): string | undefined {
  if (!isRecord(thumbnails)) return undefined;
  for (const key of ["maxres", "standard", "high", "medium", "default"]) {
    const thumbnail = thumbnails[key];
    if (isRecord(thumbnail) && typeof thumbnail.url === "string") return thumbnail.url;
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Upstream calls                                                      */
/* ------------------------------------------------------------------ */

/**
 * Calls one YouTube Data API v3 endpoint. The key is added here and nowhere else.
 * The URL is never logged, and upstream error bodies are read only for their reason code.
 */
async function callYouTube(
  endpoint: "channels" | "playlistItems",
  params: URLSearchParams,
  deadline: number
): Promise<unknown> {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) throw new RouteFailure("not_configured");

  const query = new URLSearchParams(params);
  query.set("key", apiKey);
  const timeout = timeLeft(deadline);

  let response: Response;
  try {
    response = await fetch(`${YOUTUBE_API_BASE}/${endpoint}?${query.toString()}`, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    throw isAbortError(error) ? new RouteFailure("timeout") : new RouteFailure("upstream_error");
  }

  try {
    if (!response.ok) {
      const errorBody = await readJsonLimited(response).catch(() => null);
      throw new RouteFailure(mapUpstreamFailure(response.status, extractReason(errorBody)));
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("application/json")) {
      throw new RouteFailure("upstream_error");
    }

    return await readJsonLimited(response);
  } catch (error) {
    if (error instanceof RouteFailure) throw error;
    throw isAbortError(error) ? new RouteFailure("timeout") : new RouteFailure("upstream_error");
  }
}

/** channels.list: returns the channel title and the uploads playlist ID. */
async function fetchChannelInfo(channelId: string, deadline: number): Promise<ChannelInfo> {
  const params = new URLSearchParams({
    part: "snippet,contentDetails",
    id: channelId,
    fields: "items(snippet(title),contentDetails(relatedPlaylists(uploads)))",
  });

  const data = await callYouTube("channels", params, deadline);
  const items = isRecord(data) && Array.isArray(data.items) ? data.items : [];

  // A confirmed empty result means the channel doesn't exist (or is unavailable).
  if (items.length === 0) throw new RouteFailure("not_found", true);

  const first = items[0];
  const snippet = isRecord(first) && isRecord(first.snippet) ? first.snippet : null;
  const details = isRecord(first) && isRecord(first.contentDetails) ? first.contentDetails : null;
  const related = details && isRecord(details.relatedPlaylists) ? details.relatedPlaylists : null;
  const uploads = related && typeof related.uploads === "string" ? related.uploads.trim() : "";

  if (!snippet || !UPLOADS_ID_PATTERN.test(uploads)) {
    throw new RouteFailure("upstream_error");
  }

  const channelTitle = toPlainText(
    typeof snippet.title === "string" ? snippet.title : "",
    MAX_CHANNEL_TITLE_LENGTH
  );

  return {
    channelId,
    channelTitle: channelTitle || "YouTube",
    uploadsPlaylistId: uploads,
  };
}

/** playlistItems.list: returns the latest uploads, normalised and de-duplicated. */
async function fetchVideos(channel: ChannelInfo, deadline: number): Promise<ContentItem[]> {
  const params = new URLSearchParams({
    part: "snippet",
    playlistId: channel.uploadsPlaylistId,
    maxResults: String(MAX_VIDEOS),
    fields:
      "items(snippet(title,description,publishedAt,thumbnails,resourceId(videoId)))",
  });

  const data = await callYouTube("playlistItems", params, deadline);
  const rawItems = isRecord(data) && Array.isArray(data.items) ? data.items : [];

  const items: ContentItem[] = [];
  const seenIds = new Set<string>();

  for (const raw of rawItems) {
    if (items.length >= MAX_VIDEOS) break;

    const snippet = isRecord(raw) && isRecord(raw.snippet) ? raw.snippet : null;
    if (!snippet) continue;

    const title = typeof snippet.title === "string" ? snippet.title.trim() : "";
    if (PLACEHOLDER_TITLES.has(title)) continue;

    const resource = isRecord(snippet.resourceId) ? snippet.resourceId : null;

    const normalized = normalizeYouTubeVideo({
      videoId: resource?.videoId,
      channelTitle: channel.channelTitle,
      title: snippet.title,
      description: snippet.description,
      publishedAt: snippet.publishedAt,
      thumbnailUrl: pickThumbnail(snippet.thumbnails),
    });

    if (!normalized || seenIds.has(normalized.id)) continue;
    seenIds.add(normalized.id);
    items.push(normalized);
  }

  return items;
}

/* ------------------------------------------------------------------ */
/* Responses                                                           */
/* ------------------------------------------------------------------ */

function errorResponse(
  channelId: string | null,
  errorCode: RouteErrorCode
): NextResponse<YouTubeErrorBody> {
  const body: YouTubeErrorBody = {
    ok: false,
    channelId,
    errorCode,
    message: ERROR_MESSAGE[errorCode],
    fetchedAt: new Date().toISOString(),
  };

  return NextResponse.json(body, {
    status: ERROR_STATUS[errorCode],
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function successResponse(
  body: YouTubeSuccessBody,
  refresh: boolean
): NextResponse<YouTubeSuccessBody> {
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
): Promise<NextResponse<YouTubeSuccessBody | YouTubeErrorBody>> {
  let channelId: string | null = null;

  try {
    const params = new URL(request.url).searchParams;

    // Reject unknown parameter names before anything else.
    for (const name of new Set(params.keys())) {
      if (!ALLOWED_QUERY_PARAMS.has(name)) {
        return errorResponse(null, "invalid_channel");
      }
    }

    // Exactly one channelId, and it must be a valid channel ID.
    const channelValues = params.getAll("channelId");
    if (channelValues.length !== 1) {
      return errorResponse(null, "invalid_channel");
    }

    const validChannelId = parseChannelId(channelValues[0]);
    if (!validChannelId) {
      return errorResponse(null, "invalid_channel");
    }
    channelId = validChannelId;

    // refresh may appear at most once, and if present it must be exactly "1".
    const refreshValues = params.getAll("refresh");
    if (refreshValues.length > 1) {
      return errorResponse(channelId, "invalid_channel");
    }
    if (refreshValues.length === 1 && refreshValues[0] !== "1") {
      return errorResponse(channelId, "invalid_channel");
    }
    const refresh = refreshValues.length === 1;

    // A recently confirmed "not found" is answered without spending quota.
    if (notFoundCache.get(channelId)) {
      return errorResponse(channelId, "not_found");
    }

    // Serve cached videos unless a manual refresh was requested.
    if (!refresh) {
      const cached = videoCache.get(channelId);
      if (cached) return successResponse(cached, false);
    }

    // One deadline covers all upstream calls in this request.
    const deadline = Date.now() + UPSTREAM_TOTAL_TIMEOUT_MS;

    // The uploads playlist and channel title change rarely, so they are cached for longer.
    let channel = channelCache.get(channelId);
    if (!channel) {
      channel = await fetchChannelInfo(channelId, deadline);
      channelCache.set(channelId, channel);
    }

    const items = await fetchVideos(channel, deadline);

    const body: YouTubeSuccessBody = {
      ok: true,
      channelId,
      channelTitle: channel.channelTitle,
      items,
      fetchedAt: new Date().toISOString(),
    };

    // Only successful results are cached.
    videoCache.set(channelId, body);
    return successResponse(body, refresh);
  } catch (error) {
    if (error instanceof RouteFailure) {
      if (error.confirmedNotFound && channelId) {
        notFoundCache.set(channelId, true);
      }
      return errorResponse(channelId, error.errorCode);
    }

    // Log only the error name. Never log the URL, the key, or the upstream body.
    console.error(
      "GET /api/youtube failed:",
      error instanceof Error ? error.name : "unknown error"
    );
    return errorResponse(channelId, "unknown");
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