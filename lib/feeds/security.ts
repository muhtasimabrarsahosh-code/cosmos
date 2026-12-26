// lib/feeds/security.ts
//
// SSRF protection and safe fetching for RSS feeds. Only server code (the API
// route) should import this file. It uses Node.js built-in modules, so it
// must never be imported by client components.
//
// DEADLINE
// One 8-second deadline covers the entire operation: URL validation, DNS
// resolution, every redirect hop, the request, and reading the body. When the
// deadline passes, the function returns a "timeout" failure immediately, even
// if a DNS lookup is still pending. dns.lookup() cannot be cancelled, so that
// lookup finishes in the background and its result is discarded. The shared
// AbortController also cancels any in-flight fetch or body read.
//
// KNOWN LIMITATION: DNS REBINDING
// This file resolves a hostname and checks every address it returns. Then it
// calls the built-in fetch(), which resolves the hostname again itself. An
// attacker who controls a DNS server can return a public address the first
// time and a private address the second time (DNS rebinding), which could
// bypass the check. Built-in fetch() does not accept a custom DNS lookup or a
// pinned IP address, so this cannot be fully closed without a lower-level HTTP
// client (for example, an undici Agent with a custom lookup function, which
// requires adding the undici package). The checks here still block direct
// private addresses, localhost, metadata endpoints, and unsafe redirects, and
// they make the attack much harder.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { FeedErrorCode } from "./types";

/* ------------------------------------------------------------------ */
/* Limits                                                              */
/* ------------------------------------------------------------------ */

/** Total time allowed for the whole operation, including DNS, redirects, and the body. */
export const FEED_TIMEOUT_MS = 8000;

/** Largest response body accepted, in bytes (2 MB). */
export const MAX_FEED_BYTES = 2 * 1024 * 1024;

/** Maximum number of redirects followed. */
export const MAX_REDIRECTS = 3;

const MAX_URL_LENGTH = 2048;

/** Content types accepted for feeds. Anything else is rejected. */
const ALLOWED_CONTENT_TYPES = new Set([
  "application/rss+xml",
  "application/atom+xml",
  "application/xml",
  "text/xml",
  "application/rdf+xml",
]);

/** Redirect status codes that carry a Location header we are willing to follow. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Hostname suffixes that are never public. */
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

/* ------------------------------------------------------------------ */
/* Result types                                                        */
/* ------------------------------------------------------------------ */

export type SafeFetchSuccess = {
  ok: true;
  /** The feed body as text (UTF-8). */
  body: string;
  /** The final URL after any redirects. */
  finalUrl: string;
};

export type SafeFetchFailure = {
  ok: false;
  errorCode: FeedErrorCode;
  /** Short, safe message. It never includes IP addresses or internal details. */
  message: string;
};

export type SafeFetchResult = SafeFetchSuccess | SafeFetchFailure;

/** Internal error type. Converted to a SafeFetchFailure before leaving this file. */
class FeedFailure extends Error {
  readonly errorCode: FeedErrorCode;

  constructor(errorCode: FeedErrorCode, message: string) {
    super(message);
    this.name = "FeedFailure";
    this.errorCode = errorCode;
  }
}

const TIMEOUT_MESSAGE = "The feed took too long to respond.";
const BLOCKED_MESSAGE = "This feed address points to a local or private network.";

/* ------------------------------------------------------------------ */
/* URL validation                                                      */
/* ------------------------------------------------------------------ */

/**
 * Checks the URL's shape: http or https only, no credentials, and a sensible length.
 * Throws a FeedFailure if the URL is not acceptable.
 */
export function validateFeedUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw new FeedFailure("invalid_url", "Please provide a valid feed address.");
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new FeedFailure("invalid_url", "Please provide a valid feed address.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FeedFailure("invalid_url", "Only http and https feed addresses are supported.");
  }

  // Credentials in the URL (user:pass@host) are never allowed.
  if (url.username || url.password) {
    throw new FeedFailure("invalid_url", "Feed addresses must not include a username or password.");
  }

  if (!url.hostname) {
    throw new FeedFailure("invalid_url", "Please provide a valid feed address.");
  }

  return url;
}

/* ------------------------------------------------------------------ */
/* IPv4 helpers                                                        */
/* ------------------------------------------------------------------ */

/** Converts a dotted IPv4 string to an unsigned 32-bit number, or null if invalid. */
function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

/**
 * Non-public IPv4 ranges. Cloud metadata (169.254.169.254) is inside the
 * link-local range 169.254.0.0/16, so it is blocked too.
 */
const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (includes cloud metadata)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes 255.255.255.255
];

function isBlockedIPv4(ip: string): boolean {
  const value = ipv4ToNumber(ip);
  if (value === null) return true; // unparseable: treat as unsafe

  for (const [base, prefix] of BLOCKED_IPV4_RANGES) {
    const baseValue = ipv4ToNumber(base);
    if (baseValue === null) continue;
    const size = 2 ** (32 - prefix);
    if (Math.floor(value / size) === Math.floor(baseValue / size)) {
      return true;
    }
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* IPv6 helpers                                                        */
/* ------------------------------------------------------------------ */

/**
 * Parses an IPv6 address into 16 bytes. Handles "::" compression and an
 * embedded dotted IPv4 tail (for example ::ffff:127.0.0.1). Returns null if invalid.
 */
function parseIPv6(ip: string): number[] | null {
  let text = ip;

  // Convert an embedded IPv4 tail into two hex groups.
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4ToNumber(tail);
    if (v4 === null) return null;
    const high = Math.floor(v4 / 65536).toString(16);
    const low = (v4 % 65536).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];

  let groups: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array<string>(fill).fill("0"), ...rest];
  } else {
    groups = head;
  }

  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes;
}

/**
 * IPv6 check using an allowlist. Only global unicast addresses (2000::/3) can
 * be public. This automatically blocks loopback (::1), unspecified (::),
 * IPv4-mapped (::ffff:0:0/96), IPv4-compatible, NAT64 (64:ff9b::/96), unique
 * local (fc00::/7), link-local (fe80::/10), and multicast (ff00::/8). A few
 * reserved sub-ranges inside 2000::/3 are blocked explicitly.
 */
function isBlockedIPv6(bytes: number[]): boolean {
  // Outside 2000::/3 means not global unicast.
  if ((bytes[0] & 0xe0) !== 0x20) return true;

  const startsWith = (prefix: number[]) => prefix.every((byte, i) => bytes[i] === byte);

  // 2001:db8::/32 documentation
  if (startsWith([0x20, 0x01, 0x0d, 0xb8])) return true;
  // 2002::/16 6to4 (embeds an IPv4 address)
  if (startsWith([0x20, 0x02])) return true;
  // 2001::/32 Teredo (embeds an IPv4 address)
  if (startsWith([0x20, 0x01, 0x00, 0x00])) return true;
  // 2001:2::/48 benchmarking
  if (startsWith([0x20, 0x01, 0x00, 0x02, 0x00, 0x00])) return true;
  // 2001:10::/28 and 2001:20::/28 deprecated ORCHID ranges
  if (
    bytes[0] === 0x20 &&
    bytes[1] === 0x01 &&
    (bytes[2] & 0xf0) === 0x00 &&
    ((bytes[3] & 0xf0) === 0x10 || (bytes[3] & 0xf0) === 0x20)
  ) {
    return true;
  }

  return false;
}

/* ------------------------------------------------------------------ */
/* Address and hostname checks                                         */
/* ------------------------------------------------------------------ */

/** True if an IP address (v4 or v6) is not safe to contact. */
function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedIPv4(address);
  if (family === 6) {
    const bytes = parseIPv6(address);
    if (!bytes) return true;
    return isBlockedIPv6(bytes);
  }
  return true; // not an IP address at all
}

/**
 * Checks a hostname before fetching. Blocks localhost and similar names,
 * checks IP literals directly, and resolves other names with DNS. If any
 * resolved address is unsafe, the whole hostname is rejected.
 * The DNS lookup itself cannot be cancelled; the caller's deadline handles that.
 */
async function assertPublicHostname(hostname: string, signal: AbortSignal): Promise<void> {
  throwIfExpired(signal);

  // URL.hostname keeps brackets around IPv6 literals, such as "[::1]".
  const host =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const lower = host.toLowerCase();

  // Names that point at this machine or the local network.
  if (lower === "localhost" || BLOCKED_SUFFIXES.some((suffix) => lower.endsWith(suffix))) {
    throw new FeedFailure("blocked", BLOCKED_MESSAGE);
  }

  // IP literal: check it directly, no DNS needed.
  if (isIP(host) !== 0) {
    if (isBlockedAddress(host)) {
      throw new FeedFailure("blocked", BLOCKED_MESSAGE);
    }
    return;
  }

  // Single-label names (for example "intranet") are internal by convention.
  if (!lower.includes(".")) {
    throw new FeedFailure("blocked", BLOCKED_MESSAGE);
  }

  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throwIfExpired(signal);
    throw new FeedFailure("unknown", "Cosmos couldn't find this website.");
  }

  // The deadline may have passed while DNS was resolving. Stop here if so.
  throwIfExpired(signal);

  if (addresses.length === 0) {
    throw new FeedFailure("unknown", "Cosmos couldn't find this website.");
  }

  if (addresses.some((entry) => isBlockedAddress(entry.address))) {
    throw new FeedFailure("blocked", BLOCKED_MESSAGE);
  }
}

/* ------------------------------------------------------------------ */
/* Response checks                                                     */
/* ------------------------------------------------------------------ */

function isFeedContentType(header: string | null): boolean {
  if (!header) return false;
  const mime = header.split(";")[0].trim().toLowerCase();
  return ALLOWED_CONTENT_TYPES.has(mime);
}

/** Reads the body as text, stopping early if it grows past the size limit. */
async function readBodyWithLimit(response: Response, signal: AbortSignal): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_FEED_BYTES) {
    // Release the connection. A failure here must not replace the "too large" error.
    await response.body?.cancel().catch(() => {});
    throw new FeedFailure("too_large", "This feed is too large to load.");
  }

  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    throwIfExpired(signal);
    const { done, value } = await reader.read();
    if (done) break;

    total += value.byteLength;
    if (total > MAX_FEED_BYTES) {
      await reader.cancel().catch(() => {});
      throw new FeedFailure("too_large", "This feed is too large to load.");
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder("utf-8").decode(bytes);
}

/** Resolves a Location header against the current URL and validates the result. */
function resolveRedirect(location: string, current: URL): URL {
  let next: URL;
  try {
    next = new URL(location, current);
  } catch {
    throw new FeedFailure("http_error", "The feed redirected to an invalid address.");
  }
  // Every redirect destination goes through the same URL rules as the original.
  return validateFeedUrl(next.href);
}

/* ------------------------------------------------------------------ */
/* Deadline helpers                                                    */
/* ------------------------------------------------------------------ */

/** Throws a timeout failure if the shared deadline has already passed. */
function throwIfExpired(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new FeedFailure("timeout", TIMEOUT_MESSAGE);
  }
}

/* ------------------------------------------------------------------ */
/* The fetch itself (no deadline logic in here)                        */
/* ------------------------------------------------------------------ */

async function runFetch(rawUrl: string, signal: AbortSignal): Promise<SafeFetchSuccess> {
  let url = validateFeedUrl(rawUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    throwIfExpired(signal);
    await assertPublicHostname(url.hostname, signal);
    throwIfExpired(signal);

    const response = await fetch(url, {
      // Handle redirects ourselves so each destination is checked.
      redirect: "manual",
      cache: "no-store",
      signal,
      headers: {
        Accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8",
        "User-Agent": "Cosmos/1.0 (RSS reader)",
      },
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => {});

      const location = response.headers.get("location");
      if (!location) {
        throw new FeedFailure("http_error", "The feed redirected without a destination.");
      }
      if (hop === MAX_REDIRECTS) {
        throw new FeedFailure("http_error", "The feed redirected too many times.");
      }

      url = resolveRedirect(location, url);
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new FeedFailure("http_error", `The feed responded with status ${response.status}.`);
    }

    if (!isFeedContentType(response.headers.get("content-type"))) {
      await response.body?.cancel().catch(() => {});
      throw new FeedFailure("bad_content_type", "This address doesn't provide an RSS or Atom feed.");
    }

    const body = await readBodyWithLimit(response, signal);
    return { ok: true, body, finalUrl: url.href };
  }

  // The loop always returns or throws, so this line is only a safety net.
  throw new FeedFailure("unknown", "Cosmos couldn't load this feed.");
}

/* ------------------------------------------------------------------ */
/* Main entry point                                                    */
/* ------------------------------------------------------------------ */

/**
 * Fetches a feed safely within one 8-second deadline. The deadline covers DNS
 * resolution, every redirect hop, the request, and reading the body. Never
 * throws: it always returns a SafeFetchResult the API route can send to the client.
 */
export async function fetchFeedSafely(rawUrl: string): Promise<SafeFetchResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  // This promise rejects when the deadline passes, even if DNS is still pending.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new FeedFailure("timeout", TIMEOUT_MESSAGE));
      // Cancel any in-flight fetch or body read. Work already queued is also
      // stopped by the throwIfExpired checks.
      controller.abort();
    }, FEED_TIMEOUT_MS);
  });

  try {
    return await Promise.race([runFetch(rawUrl, controller.signal), deadline]);
  } catch (error) {
    return toFailure(error);
  } finally {
    clearTimeout(timer);
  }
}

/** Converts any thrown value into a safe, structured failure. */
function toFailure(error: unknown): SafeFetchFailure {
  if (error instanceof FeedFailure) {
    return { ok: false, errorCode: error.errorCode, message: error.message };
  }

  // Aborts and timeouts from fetch or the body reader map to the same timeout code.
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return { ok: false, errorCode: "timeout", message: TIMEOUT_MESSAGE };
  }

  // Anything else: log details on the server, return a generic message.
  console.error("Feed fetch failed:", error);
  return {
    ok: false,
    errorCode: "unknown",
    message: "Cosmos couldn't load this feed.",
  };
}