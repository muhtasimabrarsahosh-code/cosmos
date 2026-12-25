// lib/feeds/parse.ts
//
// Turns RSS 2.0, RSS 1.0 (RDF), and Atom feed XML into normalised ContentItem objects.
//
// SERVER-ONLY. Uses node:crypto. Import it only from server code such as
// app/api/feed/route.ts. Never import it into a client component.
//
// This file only parses. It does not fetch URLs. Use lib/feeds/security.ts for that.
//
// Design rules:
// - Never throws. Bad input returns { ok: false, ... }.
// - A bad entry is skipped. It never stops the rest of the feed.
// - Output text is plain text. HTML is removed, and the UI renders it as normal React text.

import { createHash } from "node:crypto";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { MAX_ITEMS_PER_FEED } from "@/lib/feeds/types";
import type { ContentItem, ContentType, FeedErrorCode } from "@/lib/feeds/types";

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

export type ParseFeedInput = {
  /** Raw XML text, as returned by fetchFeedSafely. */
  xml: string;
  /** The address the feed was requested from. Used in stable item ids. */
  feedUrl: string;
  /** The name the user gave the source. Used only if the feed has no usable title. */
  fallbackSourceName: string;
  /** The fetch time. Used as the publish date when an entry's date is missing or invalid. */
  now: Date;
};

export type ParseFeedResult =
  | {
      ok: true;
      /** The feed title, or a fallback. Becomes each item's sourceName. */
      sourceName: string;
      /** At most MAX_ITEMS_PER_FEED items. May be empty for a valid feed with no entries. */
      items: ContentItem[];
    }
  | {
      ok: false;
      errorCode: FeedErrorCode;
      /** Safe, short message. It never contains parser internals. */
      message: string;
    };

/* ------------------------------------------------------------------ */
/* Limits and constants                                                */
/* ------------------------------------------------------------------ */

const DESCRIPTION_LIMIT = 280;
const TITLE_LIMIT = 200;
const SOURCE_NAME_LIMIT = 120;
const MAX_URL_LENGTH = 2048;
const MAX_XML_CHARS = 5_000_000; // a hard ceiling on the input size
const MAX_TEXT_DEPTH = 8; // stops deeply nested markup from being walked forever

const PARSE_MESSAGE = "This address doesn't contain a recognised RSS or Atom feed.";
const UNSUPPORTED_MESSAGE = "This feed uses XML features Cosmos doesn't accept.";

/** Feeds with a DOCTYPE or ENTITY declaration are rejected. This blocks XML entity-expansion attacks. */
const DTD_PATTERN = /<!DOCTYPE|<!ENTITY/i;

/** Named HTML entities that are commonly found in feeds. */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

type Obj = Record<string, unknown>;

/* ------------------------------------------------------------------ */
/* XML parser configuration                                            */
/* ------------------------------------------------------------------ */

/**
 * Parser settings:
 * - ignoreAttributes: false keeps attributes, such as the Atom link href, with an "@_" prefix.
 * - removeNSPrefix: true turns "dc:date" into "date" and "content:encoded" into "encoded".
 * - parseTagValue and parseAttributeValue: false keep everything as strings,
 *   so "007" and date strings are never converted into numbers.
 * - processEntities: true decodes standard XML entities once, such as &lt; to <.
 *   DTD-based entities are rejected earlier by DTD_PATTERN.
 * - Comments are dropped by default, and CDATA is merged into text.
 */
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
});

/* ------------------------------------------------------------------ */
/* Helpers for untyped parser output                                   */
/* ------------------------------------------------------------------ */

function asObject(value: unknown): Obj | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : undefined;
}

/** Wraps a single value in an array, so one element and many elements are handled the same. */
function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function firstObject(value: unknown): Obj | undefined {
  return asObject(asArray(value)[0]);
}

/**
 * Gathers the text inside a node, including text in child elements, and ignores attributes.
 * Depth-limited so hostile nesting can't cause runaway work.
 */
function collectText(node: unknown, depth = 0): string {
  if (depth > MAX_TEXT_DEPTH) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) {
    return node.map((child) => collectText(child, depth + 1)).join(" ");
  }

  const obj = asObject(node);
  if (!obj) return "";

  const parts: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (key.startsWith("@_")) continue; // attributes are not text
    parts.push(collectText(value, depth + 1));
  }
  return parts.join(" ");
}

/** Reads one attribute, such as "href" or "rel", from a parsed element. */
function attr(obj: Obj, name: string): string {
  const value = obj[`@_${name}`];
  return typeof value === "string" ? value.trim() : "";
}

/** Returns the first non-empty text from a list of child element names. */
function pickText(entry: Obj, names: string[]): string {
  for (const name of names) {
    const text = collectText(entry[name]).trim();
    if (text) return text;
  }
  return "";
}

/* ------------------------------------------------------------------ */
/* Text cleaning                                                       */
/* ------------------------------------------------------------------ */

/** Decodes HTML entities in one pass, so "&amp;lt;" is not turned into "<" by a second decode. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const isHex = body[1] === "x" || body[1] === "X";
      const code = isHex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      // Reject invalid code points and lone surrogates.
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
      if (code >= 0xd800 && code <= 0xdfff) return "";
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** Removes HTML comments, script and style blocks, and tags. Leaves plain "a < b" alone. */
function removeTags(input: string): string {
  let text = input.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  // An unclosed script or style block drops everything after it, so its code is never shown.
  text = text.replace(/<(script|style)\b[\s\S]*$/i, " ");

  // Repeat until stable, so nested fragments can't rebuild a tag.
  let previous: string;
  do {
    previous = text;
    text = text.replace(/<\/?[a-zA-Z][^<>]*>/g, " ");
  } while (text !== previous);

  return text;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Converts feed HTML to plain text. Order matters: tags are removed, entities are
 * decoded, and tags are removed again, so escaped markup such as "&lt;p&gt;"
 * (very common in RSS descriptions) also disappears.
 */
export function stripHtml(input: string): string {
  const withoutTags = removeTags(input);
  const decoded = decodeEntities(withoutTags);
  const withoutEscapedTags = removeTags(decoded);
  return normalizeWhitespace(decodeEntities(withoutEscapedTags));
}

/**
 * Shortens text to a limit, cutting at a word boundary where possible.
 * The result, including the ellipsis, never exceeds the limit.
 */
function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;

  const cut = text.slice(0, limit - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace > limit * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base.replace(/[\s.,;:!?-]+$/, "")}…`;
}

function cleanText(raw: string, limit: number): string {
  return truncate(stripHtml(raw), limit);
}

/* ------------------------------------------------------------------ */
/* URLs, dates, and arXiv detection                                    */
/* ------------------------------------------------------------------ */

/**
 * Returns the normalised address if it is a valid http or https URL without credentials.
 * Otherwise returns null. Only these links are shown or opened.
 */
export function toSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;

  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Uses the date if it parses. Otherwise uses the fetch time. */
function parseDate(raw: string, now: Date): string {
  const ms = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : now.toISOString();
}

/** True when the host is arxiv.org or one of its subdomains. */
function isArxivHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "arxiv.org" || host.endsWith(".arxiv.org");
  } catch {
    return false;
  }
}

/** Gets the host name of a URL, or an empty string. Used as a last-resort source name. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/* ------------------------------------------------------------------ */
/* Link handling (RSS text links and Atom link elements)                */
/* ------------------------------------------------------------------ */

/**
 * Collects possible link values from an entry, in priority order.
 * - RSS: <link>https://...</link> (text).
 * - Atom: <link rel="alternate" href="..."/> (an attribute). A missing rel means "alternate".
 * - RSS guid: used as a link only when isPermaLink is not "false".
 */
function linkCandidates(entry: Obj): string[] {
  const candidates: string[] = [];

  for (const node of asArray(entry.link)) {
    if (typeof node === "string") {
      candidates.push(node.trim());
      continue;
    }
    const link = asObject(node);
    if (!link) continue;
    const rel = attr(link, "rel") || "alternate";
    if (rel === "alternate") {
      candidates.push(attr(link, "href") || collectText(link).trim());
    }
  }

  for (const node of asArray(entry.guid)) {
    const guid = asObject(node);
    const isPermaLink = guid ? attr(guid, "isPermaLink") : "";
    const text = collectText(node).trim();
    if (text && isPermaLink !== "false") candidates.push(text);
  }

  return candidates;
}

function pickLink(entry: Obj): string | null {
  for (const candidate of linkCandidates(entry)) {
    const safe = toSafeHttpUrl(candidate);
    if (safe) return safe;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Entry normalisation                                                 */
/* ------------------------------------------------------------------ */

type EntryContext = {
  feedUrl: string;
  sourceName: string;
  feedIsArxiv: boolean;
  now: Date;
};

/** Converts one RSS item or Atom entry into a ContentItem. Returns null if the entry isn't usable. */
function normalizeEntry(entry: Obj, ctx: EntryContext): ContentItem | null {
  // Every item needs a safe http(s) link, so entries without one are skipped.
  const link = pickLink(entry);
  if (!link) return null;

  // RSS uses <guid>, Atom uses <id>. The link is the last fallback.
  const identity = pickText(entry, ["guid", "id"]) || link;

  const title = cleanText(pickText(entry, ["title"]), TITLE_LIMIT) || "Untitled";

  // Prefer the short description. Fall back to Atom summary, then full content.
  const description = cleanText(
    pickText(entry, ["description", "summary", "encoded", "content"]),
    DESCRIPTION_LIMIT
  );

  const publishedAt = parseDate(
    pickText(entry, ["pubDate", "published", "updated", "date"]),
    ctx.now
  );

  // Default to Articles. Research when the feed or the item is on arXiv.
  const type: ContentType = ctx.feedIsArxiv || isArxivHost(link) ? "Research" : "Articles";

  // A stable id: the same feed URL and item identity always give the same id, so bookmarks survive.
  const digest = createHash("sha256")
    .update(ctx.feedUrl)
    .update("\n")
    .update(identity)
    .digest("hex");

  return {
    id: `rss-${digest}`,
    title,
    sourceName: ctx.sourceName,
    type,
    description,
    publishedAt,
    url: link,
  };
}

/* ------------------------------------------------------------------ */
/* Feed structure (RSS 2.0, RSS 1.0 / RDF, Atom)                       */
/* ------------------------------------------------------------------ */

type FeedStructure = {
  title: string;
  entries: unknown[];
};

/** Finds the title and entry list for each supported format. Returns null if none matches. */
function readFeedStructure(doc: Obj): FeedStructure | null {
  // RSS 2.0: <rss><channel><title/><item/>...</channel></rss>
  const rss = asObject(doc.rss);
  if (rss) {
    const channel = firstObject(rss.channel);
    if (!channel) return null;
    return { title: collectText(channel.title), entries: asArray(channel.item) };
  }

  // RSS 1.0 (RDF): items are siblings of <channel> at the root.
  const rdf = asObject(doc.RDF);
  if (rdf) {
    const channel = firstObject(rdf.channel);
    return {
      title: channel ? collectText(channel.title) : "",
      entries: asArray(rdf.item),
    };
  }

  // Atom: <feed><title/><entry/>...</feed>
  const atom = asObject(doc.feed);
  if (atom) {
    return { title: collectText(atom.title), entries: asArray(atom.entry) };
  }

  return null;
}

function failure(errorCode: FeedErrorCode, message: string): ParseFeedResult {
  return { ok: false, errorCode, message };
}

/* ------------------------------------------------------------------ */
/* Main entry point                                                    */
/* ------------------------------------------------------------------ */

/**
 * Parses an RSS 2.0, RSS 1.0, or Atom feed.
 * - Returns at most MAX_ITEMS_PER_FEED items.
 * - Skips entries with no usable http(s) link, and duplicate ids.
 * - Never throws.
 */
export function parseFeed(input: ParseFeedInput): ParseFeedResult {
  try {
    if (typeof input.xml !== "string" || input.xml.length === 0) {
      return failure("parse_failed", PARSE_MESSAGE);
    }
    if (input.xml.length > MAX_XML_CHARS) {
      return failure("too_large", "This feed is too large to load.");
    }
    if (DTD_PATTERN.test(input.xml)) {
      return failure("parse_failed", UNSUPPORTED_MESSAGE);
    }

    // Reject malformed XML before reading it.
    if (XMLValidator.validate(input.xml) !== true) {
      return failure("parse_failed", PARSE_MESSAGE);
    }

    const doc = asObject(xmlParser.parse(input.xml));
    const structure = doc ? readFeedStructure(doc) : null;
    if (!structure) {
      return failure("parse_failed", PARSE_MESSAGE);
    }

    // Source name priority: feed title, then the user's name, then the hostname.
    const sourceName =
      cleanText(structure.title, SOURCE_NAME_LIMIT) ||
      cleanText(input.fallbackSourceName, SOURCE_NAME_LIMIT) ||
      hostOf(input.feedUrl) ||
      "Unknown source";

    // arXiv feeds are recognised by their address or by their title.
    const feedIsArxiv = isArxivHost(input.feedUrl) || /\barxiv\b/i.test(structure.title);

    const ctx: EntryContext = {
      feedUrl: input.feedUrl,
      sourceName,
      feedIsArxiv,
      now: input.now,
    };

    const items: ContentItem[] = [];
    const seenIds = new Set<string>();

    for (const entry of structure.entries) {
      if (items.length >= MAX_ITEMS_PER_FEED) break;

      const entryObject = asObject(entry);
      if (!entryObject) continue;

      // One malformed entry must not stop the rest of the feed.
      let item: ContentItem | null = null;
      try {
        item = normalizeEntry(entryObject, ctx);
      } catch {
        item = null;
      }

      if (!item || seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      items.push(item);
    }

    return { ok: true, sourceName, items };
  } catch {
    // An unexpected parser error is reported as a feed problem, not a crash.
    return failure("parse_failed", PARSE_MESSAGE);
  }
}