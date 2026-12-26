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
  /** The address the feed was finally loaded from, after redirects. Relative links resolve against it. */
  baseUrl?: string;
  /** The name the user gave the source. Used only if the feed has no usable title. */
  fallbackSourceName: string;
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
const MAX_DATE_LENGTH = 100;
const MAX_XML_CHARS = 5_000_000; // a hard ceiling on the input size
const MAX_TEXT_DEPTH = 8; // stops deeply nested markup from being walked forever

const PARSE_MESSAGE = "This address doesn't contain a recognised RSS or Atom feed.";
const UNSUPPORTED_MESSAGE = "This feed uses XML features Cosmos doesn't accept.";

/** Entity names for the Latin-1 characters U+00A1 to U+00FF, in code point order. */
const LATIN1_ENTITY_NAMES = (
  "iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr " +
  "deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest " +
  "Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml " +
  "ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig " +
  "agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml " +
  "eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml"
).split(" ");

/** Named HTML entities that are commonly found in feeds. Names are case-sensitive (Eacute, eacute). */
const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ...LATIN1_ENTITY_NAMES.map((name, i): [string, string] => [name, String.fromCharCode(0xa1 + i)]),
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["ndash", "–"],
  ["mdash", "—"],
  ["hellip", "…"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
  ["sbquo", "‚"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["bdquo", "„"],
  ["lsaquo", "‹"],
  ["rsaquo", "›"],
  ["bull", "•"],
  ["euro", "€"],
  ["trade", "™"],
  ["OElig", "Œ"],
  ["oelig", "œ"],
  ["Scaron", "Š"],
  ["scaron", "š"],
  ["Yuml", "Ÿ"],
]);

type Obj = Record<string, unknown>;

/* ------------------------------------------------------------------ */
/* XML parser configuration                                            */
/* ------------------------------------------------------------------ */

/** Thrown while parsing when the document contains a DOCTYPE or another "<!" declaration. */
class DtdFoundError extends Error {}

const XML_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);

/** True for the characters XML allows. Control characters and lone surrogates are not among them. */
function isXmlCharacter(code: number): boolean {
  return (
    code === 0x9 || code === 0xa || code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

/**
 * Replaces the parser's entity handling, so a feed can never define its own entities. The parser
 * calls addInputEntities whenever it reads a DOCTYPE, wherever that is, and this rejects the feed.
 * Relying on the parser matters: a separate check can disagree with it about malformed markup.
 */
const createEntityDecoder = (decodeNumeric: boolean) => ({
  addInputEntities(): void {
    throw new DtdFoundError();
  },
  /**
   * Decodes the five standard XML entities and numeric references, such as "&#38;", in one pass.
   * So "&amp;#38;" becomes the text "&#38;" and no more. Others are left for decodeEntities.
   * Numeric references are kept when decodeNumeric is false. See readLegacyStructure.
   */
  decode(text: string): string {
    return text.replace(/&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-f]+));/gi, (match, name, decimal, hex) => {
      if (name) return XML_ENTITIES.get(name) ?? match;
      if (!decodeNumeric) return match;
      const code = decimal ? parseInt(decimal, 10) : parseInt(hex, 16);
      return isXmlCharacter(code) ? String.fromCodePoint(code) : match;
    });
  },
  setExternalEntities(): void {},
  setXmlVersion(): void {},
  reset(): void {},
});

/** The elements this parser reads. Only these ever lose a prefix, so no other name can appear. */
const FEED_ELEMENTS: ReadonlySet<string> = new Set([
  "rss", "RDF", "channel", "item", "feed", "entry",
  "title", "link", "description", "summary", "content", "guid", "id", "pubDate", "published", "updated",
]);

const RSS_1_NAMESPACE = "http://purl.org/rss/1.0/";

/** Usual prefixes for Atom elements inside an RSS feed. */
const ATOM_PREFIXES: ReadonlySet<string> = new Set(["atom", "atom10", "a10"]);

/** Prefixes whose meaning is tracked, besides the root element's own. */
const TRACKED_PREFIXES = ["rss", ...ATOM_PREFIXES, "dc", "content", "media", "itunes"];

/** The usual prefix of each extension, for feeds that write <date xmlns="..."> instead of <dc:date>. */
const EXTENSION_NAMESPACES: ReadonlyMap<string, string> = new Map([
  ["http://www.w3.org/2005/Atom", "atom"],
  ["http://purl.org/dc/elements/1.1/", "dc"],
  ["http://purl.org/rss/1.0/modules/content/", "content"],
  ["http://search.yahoo.com/mrss/", "media"],
  ["http://www.itunes.com/dtds/podcast-1.0.dtd", "itunes"],
]);

/** Other addresses that feeds use for the same extensions. */
const ALTERNATIVE_NAMESPACES: readonly (readonly [string, string])[] = [
  ["http://purl.org/atom/ns#", "atom"],
  ["http://purl.org/dc/terms/", "dc"],
  ["http://video.search.yahoo.com/mrss/", "media"],
  ["http://tools.search.yahoo.com/mrss/", "media"],
  ["http://www.rssboard.org/media-rss", "media"],
];

/** Ignores differences that are common mistakes: https, "www.", letter case, and the last slash. */
function normalizeNamespace(uri: string): string {
  return uri.trim().toLowerCase().replace(/^https?:\/\/(?:www\.)?/, "").replace(/[/#]$/, "");
}

const PREFIX_BY_NAMESPACE: ReadonlyMap<string, string> = new Map(
  [...EXTENSION_NAMESPACES, ...ALTERNATIVE_NAMESPACES].map(([uri, prefix]) => [normalizeNamespace(uri), prefix])
);

/** True if an extension prefix has its usual meaning. One that is never declared is trusted. */
function hasUsualMeaning(usualPrefix: string, namespace: string | undefined): boolean {
  return namespace === undefined || PREFIX_BY_NAMESPACE.get(normalizeNamespace(namespace)) === usualPrefix;
}

/** Extension elements that mean the same as the plain field, so they are read as that field. */
const STANDARD_EXTENSIONS: ReadonlySet<string> = new Set([
  "content:encoded",
  "dc:date",
  "atom:link",
  "atom:id",
  "atom:published",
  "atom:updated",
]);

/** Comments and CDATA never get here, so "!" means a stray declaration, such as "<!doctype". */
function rejectDeclaration(name: string): string {
  if (name.startsWith("!")) throw new DtdFoundError();
  return name;
}

/** Reads a standard extension as the plain field. Any other extension keeps its usual prefix. */
function simplifyExtension(prefix: string, localName: string): string {
  const fullName = `${prefix}:${localName}`;
  return STANDARD_EXTENSIONS.has(fullName) ? localName : fullName;
}

/**
 * Creates the function that simplifies tag names in one document. It removes a prefix only when
 * the element belongs to the feed format or is a standard extension. Every other prefix is kept,
 * because extensions reuse names: media:title is a photo caption, and foo:link could be anything.
 *
 * An xmlns attribute can change what a prefix, or no prefix, means for an element and everything
 * inside it. An element is renamed "foreign:...", so it is never read, if the feed format's prefix
 * no longer means what it does at the root, or if an extension prefix is declared, at any level,
 * with an unrelated meaning. A prefix that isn't declared is trusted to have its usual meaning.
 * So is one that the root itself declares with an unknown address, except for the Atom prefixes,
 * because a wrong atom:link would replace the item's address.
 */
function createTagNameSimplifier() {
  let root: { prefix: string; name: string; namespaces: ReadonlyMap<string, string> } | undefined;
  // The meanings of each tracked prefix, innermost last. "" stands for elements without a prefix.
  const namespaces = new Map<string, { depth: number; uri: string }[]>();
  const namespaceOf = (prefix: string) => namespaces.get(prefix)?.at(-1)?.uri;

  return (
    name: string,
    path: string | { getDepth(): number },
    attributes: Record<string, string> | undefined
  ): string => {
    if (name.startsWith("?")) return name; // a processing instruction, such as <?xml?>

    const colon = name.indexOf(":");
    const prefix = name.slice(0, Math.max(colon, 0));
    const localName = name.slice(colon + 1);
    const depth = typeof path === "string" ? 0 : path.getDepth();

    // Forget elements that have ended, then note what this one declares.
    for (const meanings of namespaces.values()) {
      while (meanings.length > 0 && meanings[meanings.length - 1].depth >= depth) meanings.pop();
    }
    const outerDefault = namespaceOf("");
    if (attributes) {
      for (const tracked of new Set(["", root?.prefix ?? prefix, ...TRACKED_PREFIXES])) {
        const uri = attributes[tracked ? `@_xmlns:${tracked}` : "@_xmlns"];
        if (uri === undefined) continue;
        if (!namespaces.has(tracked)) namespaces.set(tracked, []);
        namespaces.get(tracked)?.push({ depth, uri });
      }
    }
    root ??= {
      prefix,
      name: localName,
      namespaces: new Map([...namespaces].map(([key, meanings]) => [key, meanings[0].uri])),
    };

    const namespace = namespaceOf(prefix);
    const rootNamespace = root.namespaces.get(prefix);
    const usualPrefix = ATOM_PREFIXES.has(prefix) ? "atom" : prefix;

    if (!prefix) {
      // Only a new meaning matters. An empty one is a common mistake, and so is one on <channel>.
      if (!namespace || namespace === outerDefault || localName === "channel") return name;
      const formatNamespaces = [rootNamespace, root.namespaces.get(root.prefix), RSS_1_NAMESPACE];
      if (formatNamespaces.includes(namespace)) return name;
      const extension = EXTENSION_NAMESPACES.get(namespace);
      return extension ? simplifyExtension(extension, localName) : `foreign:${localName}`;
    }

    if (prefix === root.prefix) {
      const isWrongAtom = usualPrefix === "atom" && !hasUsualMeaning("atom", namespace);
      if (namespace !== rootNamespace || isWrongAtom) return `foreign:${localName}`;
      return FEED_ELEMENTS.has(localName) ? localName : name;
    }
    if (prefix === "rss") {
      const isRss1 = root.name === "RDF" && (namespace ?? RSS_1_NAMESPACE) === RSS_1_NAMESPACE;
      return isRss1 && FEED_ELEMENTS.has(localName) ? localName : name;
    }

    // Only tracked prefixes have a known namespace here, and all of them are extensions.
    const isTrustedRoot = usualPrefix !== "atom" && namespace === rootNamespace;
    if (!isTrustedRoot && !hasUsualMeaning(usualPrefix, namespace)) return `foreign:${localName}`;
    return simplifyExtension(usualPrefix, localName);
  };
}

/**
 * Parser settings:
 * - ignoreAttributes: false keeps attributes, such as the Atom link href, with an "@_" prefix.
 * - transformTagName rejects "<!" declarations, and updateTag removes some namespace prefixes.
 *   jPath: false gives updateTag the element's depth. See createTagNameSimplifier.
 * - parseTagValue and parseAttributeValue: false keep everything as strings,
 *   so "007" and date strings are never converted into numbers.
 * - processEntities: true decodes entities through createEntityDecoder, which also rejects a DOCTYPE.
 * - Comments are dropped by default, and CDATA is merged into text.
 */
function parseXml(xml: string, decodeNumeric = true): unknown {
  const xmlParser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    transformTagName: rejectDeclaration,
    updateTag: createTagNameSimplifier(),
    jPath: false,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: true,
    processEntities: true,
    entityDecoder: createEntityDecoder(decodeNumeric),
  });
  return xmlParser.parse(xml);
}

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

/** Script and style elements, for feeds that write HTML as XML elements, such as Atom XHTML. */
const CODE_ELEMENT = /^(?:.*:)?(?:script|style)$/i;

/**
 * Gathers the text inside a node, including text in child elements. Ignores attributes and code.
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
    if (key.startsWith("@_") || CODE_ELEMENT.test(key)) continue; // not text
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
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body.startsWith("#")) {
      const isHex = body[1] === "x" || body[1] === "X";
      const code = isHex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      // Reject invalid code points and lone surrogates.
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
      if (code >= 0xd800 && code <= 0xdfff) return "";
      return String.fromCodePoint(code);
    }
    // The lowercase fallback accepts common misspellings such as "&NBSP;".
    return NAMED_ENTITIES.get(body) ?? NAMED_ENTITIES.get(body.toLowerCase()) ?? match;
  });
}

/*
 * The functions below run in linear time. Feeds are untrusted, and a pattern that rescans the
 * text for every "<!--" or "<script" could keep the server busy for minutes on a 2 MB feed.
 */

/**
 * Replaces complete comments, and complete script and style blocks with their content, with a
 * space. Works from left to right and follows the rules browsers use, because reading broken
 * markup differently could reveal code: "<!-->" is a whole comment, "<!--" inside a script is not
 * a comment, and "</script x>" ends a script. An unclosed comment is left as text.
 */
function removeCommentsAndCode(text: string): string {
  const opener = /<!--|<(script|style)(?=[\s/>]|$)/gi;
  const closers: Record<string, RegExp> = {
    comment: /--!?>/g,
    script: /<\/script(?=[\s/>])/gi,
    style: /<\/style(?=[\s/>])/gi,
  };
  // Once nothing closes a block, later blocks of that kind aren't closed either.
  const exhausted = new Set<string>();
  let result = "";
  let position = 0;

  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const kind = match[1]?.toLowerCase() ?? "comment";
    if (exhausted.has(kind)) continue;

    const end = findBlockEnd(text, match.index, kind, closers[kind]);
    if (end === -1) {
      exhausted.add(kind);
      continue;
    }
    result += `${text.slice(position, match.index)} `;
    position = end;
    opener.lastIndex = end;
  }

  return result + text.slice(position);
}

/** Returns the position after a comment, script, or style block, or -1 if it is never closed. */
function findBlockEnd(text: string, start: number, kind: string, closer: RegExp): number {
  if (kind === "comment") {
    closer.lastIndex = start + 2; // the dashes of "<!-->" both open and close it
    let match = closer.exec(text);
    if (match?.[0] === "--!>" && match.index < start + 4) match = closer.exec(text);
    return match ? closer.lastIndex : -1;
  }

  const openerEnd = text.indexOf(">", start);
  if (openerEnd === -1) return -1;
  closer.lastIndex = openerEnd + 1;
  const match = closer.exec(text);
  if (!match) return -1;

  // After "<script><!--<script>", browsers don't end the script here. Treat it as never closed.
  if (kind === "script") {
    const body = text.slice(openerEnd + 1, match.index);
    const comment = body.indexOf("<!--", Math.max(0, body.lastIndexOf("-->")));
    if (comment !== -1 && /<script[\s/>]/i.test(body.slice(comment))) return -1;
  }

  const closerEnd = text.indexOf(">", closer.lastIndex);
  return closerEnd === -1 ? -1 : closerEnd + 1;
}

/**
 * Replaces tags with a space, innermost first, so nested fragments can't rebuild a tag.
 * Leaves plain "a < b" alone. With keepScriptTags, script and style tags stay as text.
 */
function removeSimpleTags(text: string, keepScriptTags: boolean): string {
  const tagStart = keepScriptTags ? /^\/?(?!(?:script|style)\b)[a-z]/i : /^\/?[a-z]/i;
  const pieces: string[] = [];
  // Positions in `pieces` of each "<" that a later ">" could still close.
  let open: number[] = [];

  for (const piece of text.split(/([<>])/)) {
    if (piece === "<") {
      open.push(pieces.length);
    } else if (piece === ">" && open.length > 0) {
      const start = open[open.length - 1];
      if (tagStart.test(pieces[start + 1] ?? "")) {
        open.pop();
        pieces.length = start;
        pieces.push(" ");
        continue;
      }
      open = []; // this ">" is text, so it also ends any tag further out
    }
    pieces.push(piece);
  }

  return pieces.join("");
}

/**
 * Removes HTML comments, script and style blocks, and tags.
 * With keepLoneScriptTags, a script or style tag that has no partner is kept as text,
 * because in a title it is a mention ("How the <script> tag works"), not code.
 */
function removeTags(input: string, keepLoneScriptTags: boolean): string {
  let text = removeCommentsAndCode(input);
  if (!keepLoneScriptTags) {
    // An unclosed script or style block drops everything after it, so its code is never shown.
    text = text.replace(/<(script|style)\b[\s\S]*$/i, " ");
  }
  return removeSimpleTags(text, keepLoneScriptTags);
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Converts feed HTML to plain text. Order matters: tags are removed, entities are
 * decoded, and tags are removed again, so escaped markup such as "&lt;p&gt;"
 * (very common in RSS descriptions) also disappears. Entities are decoded only once, so
 * text that shows an entity, such as "Use &amp;eacute;", keeps it.
 */
export function stripHtml(input: string, keepLoneScriptTags = false): string {
  const withoutTags = removeTags(input, keepLoneScriptTags);
  const decoded = decodeEntities(withoutTags);
  const withoutEscapedTags = removeTags(decoded, keepLoneScriptTags);
  return normalizeWhitespace(withoutEscapedTags);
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

function cleanTitle(raw: string, limit: number): string {
  return truncate(stripHtml(raw, true), limit);
}

/* ------------------------------------------------------------------ */
/* URLs, dates, and arXiv detection                                    */
/* ------------------------------------------------------------------ */

/**
 * Matches an address that has a scheme but isn't "http://host" or "https://host". The URL class
 * repairs some of these, so "http:404" would become "http://0.0.1.148/" or a relative path.
 */
const MALFORMED_ABSOLUTE = /^(?!https?:\/\/[^/\\])[a-z][a-z0-9+.-]*:/i;

/**
 * Control characters that no address may contain. The URL class removes leading ones, so they could
 * hide a malformed scheme. Tabs and line breaks are allowed, because feeds may wrap long links.
 */
const FORBIDDEN_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

/**
 * Returns the normalised address if it is a valid http or https URL without credentials.
 * Otherwise returns null. Only these links are shown or opened. Relative addresses are
 * accepted only when a base is given.
 */
export function toSafeHttpUrl(raw: string, base?: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  if (FORBIDDEN_CONTROL.test(trimmed)) return null;
  // The URL class ignores tabs and line breaks, so they must not hide a scheme from this check.
  if (MALFORMED_ABSOLUTE.test(trimmed.replace(/[\t\r\n]/g, ""))) return null;

  try {
    const url = new URL(trimmed, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

/**
 * Offsets from UTC in minutes. Abbreviations with several common meanings are left out, so a date
 * that relies on one counts as unknown: BST (Britain, Bangladesh) and IST (India, Israel, Ireland).
 * The US ones are kept because RFC 822, which RSS dates follow, defines them. So CST is always US
 * Central Time (-06:00), never China Standard Time, which feeds must write as +0800.
 */
const ZONE_OFFSETS: ReadonlyMap<string, number> = new Map([
  ["z", 0], ["ut", 0], ["utc", 0], ["gmt", 0], ["wet", 0],
  ["cet", 60], ["west", 60], ["cest", 120], ["eet", 120], ["sast", 120],
  ["eest", 180], ["msk", 180], ["hkt", 480], ["jst", 540], ["kst", 540],
  ["aest", 600], ["aedt", 660], ["nzst", 720], ["nzdt", 780],
  ["edt", -240], ["est", -300], ["cdt", -300], ["cst", -360],
  ["mdt", -360], ["mst", -420], ["pdt", -420], ["pst", -480],
]);

const WEEKDAY =
  "(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\\.?,?\\s*)?";
const DAY = "(?<day>\\d{1,2})(?:st|nd|rd|th)?";
const MONTH_NAME = "(?<monthName>[a-z]{3,9})\\.?";
const CLOCK =
  "(?<hour>\\d{1,2}):(?<minute>\\d{2})(?::(?<second>\\d{2})(?:[.,](?<fraction>\\d{1,9}))?)?(?:\\s*(?<half>am|pm)\\b)?";
/** A name may follow a numeric offset, as in "+0600 BST". The offset decides, so any name is fine. */
const ZONE =
  "(?:\\s*(?<zone>(?:gmt|utc)?[+-]\\d{1,2}(?::?\\d{2})?|[a-z]{1,5})(?:(?<=\\d)\\s+[a-z]{2,5})?)?";

/** The only accepted date formats. Each has a day, a month, and a year, so nothing is guessed. */
const DATE_PATTERNS: readonly RegExp[] = [
  // 2026-12-01, 2026-12-01T10:00:00Z, 2026-12-01 10:00:00 +01:00
  `(?<year>\\d{4})([-/])(?<month>\\d{1,2})\\2(?<day>\\d{1,2})(?:[t\\s]${CLOCK}${ZONE})?`,
  // Tue, 01 Dec 2026 10:00:00 GMT (the RSS standard), 1-Dec-26
  `${WEEKDAY}${DAY}[\\s-]+${MONTH_NAME},?[\\s-]+(?<year>\\d{4}|\\d{2})(?:,?\\s+${CLOCK}${ZONE})?`,
  // December 1, 2026 10:00 PM EST
  `${WEEKDAY}${MONTH_NAME}\\s+${DAY},?\\s+(?<year>\\d{4})(?:,?\\s+${CLOCK}${ZONE})?`,
  // Tue Dec 01 10:00:00 GMT 2026
  `${WEEKDAY}${MONTH_NAME}\\s+${DAY}\\s+${CLOCK}${ZONE}\\s+(?<year>\\d{4})`,
].map((pattern) => new RegExp(`^${pattern}$`, "i"));

/** Offset from UTC in minutes. No zone means UTC. Returns null for a zone that isn't known. */
function zoneOffset(zone: string | undefined): number | null {
  if (!zone) return 0;

  const numeric = /^(?:gmt|utc)?([+-])(\d{1,2}?):?(\d{2})?$/i.exec(zone);
  if (!numeric) return ZONE_OFFSETS.get(zone.toLowerCase()) ?? null;

  const hours = Number(numeric[2]);
  const minutes = Number(numeric[3] ?? 0);
  // Real offsets go no further than 14 hours.
  if (minutes > 59 || hours * 60 + minutes > 14 * 60) return null;
  return (numeric[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
}

/** Converts matched date parts to an ISO 8601 date. Impossible dates, such as 31 February, fail. */
function dateFromParts(parts: Record<string, string | undefined>): string | undefined {
  const name = parts.monthName?.toLowerCase();
  const month = name
    ? MONTHS.findIndex((full) => full.startsWith(name === "sept" ? "sep" : name))
    : Number(parts.month) - 1;

  // RFC 2822: two-digit years up to 49 are in the 2000s.
  let year = Number(parts.year);
  if (parts.year?.length === 2) year += year < 50 ? 2000 : 1900;

  const day = Number(parts.day);
  const minute = Number(parts.minute ?? 0);
  const second = Number(parts.second ?? 0);
  let hour = Number(parts.hour ?? 0);
  if (parts.half) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (parts.half.toLowerCase() === "pm" ? 12 : 0);
  }

  // Years before 1900 are placeholders, such as 0001-01-01 for "no date".
  if (month < 0 || month > 11 || year < 1900) return undefined;
  if (hour > 23 || minute > 59 || second > 60) return undefined;

  const midnight = new Date(Date.UTC(year, month, day));
  if (midnight.getUTCMonth() !== month || midnight.getUTCDate() !== day) return undefined;

  const offset = zoneOffset(parts.zone);
  if (offset === null) return undefined;

  const milliseconds = Number((parts.fraction ?? "").padEnd(3, "0").slice(0, 3));
  const clock = ((hour * 60 + minute - offset) * 60 + second) * 1000 + milliseconds;
  return new Date(midnight.getTime() + clock).toISOString();
}

/**
 * Trailing comments that never change a date: names for UTC, which is already the default, and
 * weekdays. Any zone or offset before the comment still decides.
 */
const NEUTRAL_COMMENT =
  / ?\((?:utc?|gmt|z|coordinated universal time|greenwich mean time|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\)$/i;

/**
 * Returns an ISO 8601 date, or undefined if the text isn't a complete date in a known format.
 * Date.parse isn't used, because it guesses: it reads "Issue 12" as a day in 2001.
 */
function parseDate(raw: string): string | undefined {
  if (raw.length > MAX_DATE_LENGTH) return undefined;
  // A trailing comment only repeats a zone that is already given, as in "+0100 (CET)", so it is
  // dropped. Without one, as in "10:00 (CET)", the comment is the zone, so it must be a known one.
  // An offset only counts after a time, because the year in "1-Jul-2026 (BST)" looks like one.
  // Without a time, a known zone doesn't matter either: "1-Jul-2026 (CET)" is that day, like
  // "1-Jul-2026". An ambiguous one, such as BST, still makes the date unknown.
  const text = normalizeWhitespace(raw)
    .replace(NEUTRAL_COMMENT, "")
    .replace(/^([^:]*?) ?\(([a-z]{1,5})\)$/i, (match, day, zone) => (ZONE_OFFSETS.has(zone.toLowerCase()) ? day : match))
    .replace(/(?<=:\d{2}(?:[.,]\d+)?\s*(?:[ap]m)?\s*(?:gmt|utc)?[+-]\d{1,2}:?\d{2}|[a-z])(?<![ap]m) ?\([^()]*\)$/i, "")
    .replace(/\(([a-z]{1,5})\)$/i, "$1");

  for (const pattern of DATE_PATTERNS) {
    const parts = pattern.exec(text)?.groups;
    if (parts) return dateFromParts(parts);
  }
  return undefined;
}

/** Returns the first usable date in an entry, so a valid dc:date rescues an invalid pubDate. */
function pickDate(entry: Obj): string | undefined {
  for (const name of ["pubDate", "published", "updated", "date"]) {
    for (const node of asArray(entry[name])) {
      const date = parseDate(collectText(node));
      if (date) return date;
    }
  }
  return undefined;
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

/*
 * What counts as a relative link. Spaces and backslashes are never allowed, and "/post",
 * "./post", "../post", and "?p=1" are always clear. Other forms depend on where the value is.
 */
const CLEAR_RELATIVE = "(?:\\.{0,2}\\/|\\?)[^\\s\\\\]*";
const PATH_REST = '[^\\s\\\\<>"]*';
/** Placeholders and addresses with a broken or missing "https://". */
const NOT_A_PATH = "n\\/a$|www\\.|https?\\/";

/*
 * The text of an RSS <link> can be anything, so it must look like a path:
 * - "post/1", but not only words ("and/or") or a short number ("24/7", "12/01/2026"). The first
 *   part must have no dot, because "example.com/post" is an address missing its https://.
 * - "page.html", for file endings that aren't also domain endings.
 *
 * Known limit: RSS doesn't say whether the text is an address, so some values can't be told apart.
 * A real link made only of words, such as "blog/about", is skipped because it looks like "and/or".
 * Text such as "covid-19/flu" is taken for a link. Feeds avoid both by using complete addresses.
 */
const ONLY_WORDS = "\\p{L}+(?:\\/\\p{L}+)+[.,;!]?$";
const ONLY_NUMBERS = "\\d{1,3}(?:\\/\\d+)+$";
const PAGE_FILE = '[^\\s\\\\/?#:@<>"]+\\.(?:html?|xhtml|shtml|php|aspx?|jsp|cgi|xml|pdf|txt)';
const RELATIVE_TEXT = new RegExp(
  `^(?:${CLEAR_RELATIVE}|(?!${NOT_A_PATH}|${ONLY_WORDS}|${ONLY_NUMBERS})` +
    `(?:[^\\s\\\\/?#:.@<>"]+/${PATH_REST}|${PAGE_FILE}(?:[/?#]${PATH_REST})?))$`,
  "iu"
);

/*
 * Attributes such as an Atom href always hold an address, and the Atom standard (RFC 4287) allows
 * any relative reference there, such as "about", "and/or", or "v1.2/notes". The only exceptions
 * are obvious mistakes: the placeholders above, and domains such as "example.com/post".
 */
const DOMAIN = "[^/?#]*\\.(?:com|net|org|edu|gov|info|io|co|dev|app)(?:[/?#]|$)";
const RELATIVE_ATTRIBUTE = new RegExp(
  `^(?:${CLEAR_RELATIVE}|(?!${NOT_A_PATH}|${DOMAIN})[^\\s\\\\/?#:<>"]+(?:[/?#]${PATH_REST})?)$`,
  "iu"
);

type LinkValue = {
  value: string;
  fromAttribute: boolean;
  /** The link element's own xml:base, or an empty string. */
  xmlBase: string;
};

/** What relative links resolve against. Each nested element may change it with xml:base. */
type LinkBase = {
  /** The address from the xml:base attributes so far. Starts as the feed's own address. */
  address: string;
  /** Used instead while no xml:base has been set: the site in an RSS channel's <link>. */
  fallback: string | null;
};

/** Resolves a link against a base address. Returns null for text that isn't clearly a link. */
function resolveLink(link: LinkValue, base: LinkBase): string | null {
  const absolute = toSafeHttpUrl(link.value);
  if (absolute) return absolute;

  const pattern = link.fromAttribute ? RELATIVE_ATTRIBUTE : RELATIVE_TEXT;
  if (!pattern.test(link.value)) return null;
  const { address, fallback } = applyXmlBase(link.xmlBase, base);
  return toSafeHttpUrl(link.value, fallback ?? address);
}

/**
 * Applies one element's xml:base to the base it inherits. A relative value resolves against the
 * inherited xml:base, or the feed's own address, never the fallback. An unusable one is ignored.
 */
function applyXmlBase(value: string, inherited: LinkBase): LinkBase {
  if (!value) return inherited;
  const address = resolveLink(
    { value, fromAttribute: true, xmlBase: "" },
    { address: inherited.address, fallback: null }
  );
  return address ? { address, fallback: null } : inherited;
}

/**
 * Collects the <link> values of an entry or channel.
 * - RSS: <link>https://...</link> (text).
 * - Atom: <link rel="alternate" href="..."/> (an attribute). A missing rel means "alternate".
 */
function linkValues(entry: Obj): LinkValue[] {
  const candidates: LinkValue[] = [];

  for (const node of asArray(entry.link)) {
    if (typeof node === "string") {
      candidates.push({ value: node.trim(), fromAttribute: false, xmlBase: "" });
      continue;
    }
    const link = asObject(node);
    if (!link) continue;
    const rel = attr(link, "rel") || "alternate";
    if (rel === "alternate") {
      const href = attr(link, "href");
      candidates.push({
        value: href || collectText(link).trim(),
        fromAttribute: href !== "",
        xmlBase: attr(link, "xml:base"),
      });
    }
  }

  return candidates;
}

/** Collects RSS guid values that may be links: those where isPermaLink is not "false". */
function guidValues(entry: Obj): string[] {
  const candidates: string[] = [];

  for (const node of asArray(entry.guid)) {
    const guid = asObject(node);
    const isPermaLink = guid ? attr(guid, "isPermaLink") : "";
    const text = collectText(node).trim();
    if (text && isPermaLink !== "false") candidates.push(text);
  }

  return candidates;
}

/**
 * Picks the entry's link. Complete addresses come first, then relative links such as "/post/1".
 * A guid must be complete, because a plain id such as "12345" would look like a relative link.
 */
function pickLink(entry: Obj, feedBase: LinkBase): string | null {
  const links = linkValues(entry);
  const base = applyXmlBase(attr(entry, "xml:base"), feedBase);

  for (const candidate of [...links.map((link) => link.value), ...guidValues(entry)]) {
    const safe = toSafeHttpUrl(candidate);
    if (safe) return safe;
  }
  for (const link of links) {
    const safe = resolveLink(link, base);
    if (safe) return safe;
  }
  return null;
}

/**
 * Adds the site in an RSS channel's <link> as the fallback for item links, because RSS links are
 * usually relative to the site. An xml:base that applies to the items always wins over it.
 */
function withSiteFallback(
  itemBase: LinkBase,
  channel: Obj | undefined,
  channelBase: LinkBase,
  documentBase: LinkBase
): LinkBase {
  // applyXmlBase returns the same object until an xml:base is set.
  if (!channel || itemBase !== documentBase) return itemBase;

  for (const link of linkValues(channel)) {
    const site = resolveLink(link, channelBase);
    if (site) return { ...itemBase, fallback: site };
  }
  return itemBase;
}

/* ------------------------------------------------------------------ */
/* Entry normalisation                                                 */
/* ------------------------------------------------------------------ */

type EntryContext = {
  feedUrl: string;
  /** What relative links in entries resolve against. */
  base: LinkBase;
  sourceName: string;
  feedIsArxiv: boolean;
};

/** The text that identifies an entry. RSS uses <guid>, Atom uses <id>. The link is the last fallback. */
function identityOf(entry: Obj, link: string | null): string | null {
  return pickText(entry, ["guid", "id"]) || link;
}

/** A stable id: the same feed URL and item identity always give the same id, so bookmarks survive. */
function createItemId(feedUrl: string, identity: string): string {
  const digest = createHash("sha256").update(feedUrl).update("\n").update(identity).digest("hex");
  return `rss-${digest}`;
}

/** Converts one RSS item or Atom entry into a ContentItem. Returns null if the entry isn't usable. */
function normalizeEntry(entry: Obj, ctx: EntryContext): ContentItem | null {
  // Every item needs a safe http(s) link, so entries without one are skipped.
  const link = pickLink(entry, ctx.base);
  if (!link) return null;

  // The entry's own title wins. Known extension titles are used only when there is no other.
  const title =
    cleanTitle(
      pickText(entry, ["title", "dc:title", "atom:title", "media:title", "itunes:title"]),
      TITLE_LIMIT
    ) || "Untitled";

  // Prefer the short description. Fall back to Atom summary, full content, then extensions.
  const description = cleanText(
    pickText(entry, [
      "description",
      "summary",
      "encoded",
      "content",
      "dc:description",
      "atom:summary",
      "atom:content",
      "itunes:summary",
      "media:description",
    ]),
    DESCRIPTION_LIMIT
  );

  const publishedAt = pickDate(entry);

  // Default to Articles. Research when the feed or the item is on arXiv.
  const type: ContentType = ctx.feedIsArxiv || isArxivHost(link) ? "Research" : "Articles";

  const item: ContentItem = {
    id: createItemId(ctx.feedUrl, identityOf(entry, link) ?? link),
    title,
    sourceName: ctx.sourceName,
    type,
    description,
    url: link,
  };
  if (publishedAt) item.publishedAt = publishedAt;

  return item;
}

/* ------------------------------------------------------------------ */
/* Feed structure (RSS 2.0, RSS 1.0 / RDF, Atom)                       */
/* ------------------------------------------------------------------ */

type FeedStructure = {
  title: string;
  /** What relative links in entries resolve against. */
  base: LinkBase;
  entries: unknown[];
};

/**
 * Finds the title, base address, and entry list for each supported format.
 * Returns null if none matches.
 */
function readFeedStructure(doc: Obj, documentUrl: string): FeedStructure | null {
  const documentBase: LinkBase = { address: documentUrl, fallback: null };

  // RSS 2.0: <rss><channel><title/><item/>...</channel></rss>
  const rss = asObject(doc.rss);
  if (rss) {
    const channel = firstObject(rss.channel);
    if (!channel) return null;
    const rootBase = applyXmlBase(attr(rss, "xml:base"), documentBase);
    const channelBase = applyXmlBase(attr(channel, "xml:base"), rootBase);
    return {
      title: collectText(channel.title),
      base: withSiteFallback(channelBase, channel, channelBase, documentBase),
      entries: asArray(channel.item),
    };
  }

  // RSS 1.0 (RDF): items are siblings of <channel> at the root.
  const rdf = asObject(doc.RDF);
  if (rdf) {
    const channel = firstObject(rdf.channel);
    const rootBase = applyXmlBase(attr(rdf, "xml:base"), documentBase);
    // Items are outside <channel> here, so its xml:base applies only to its own link.
    const channelBase = channel ? applyXmlBase(attr(channel, "xml:base"), rootBase) : rootBase;
    return {
      title: channel ? collectText(channel.title) : "",
      base: withSiteFallback(rootBase, channel, channelBase, documentBase),
      entries: asArray(rdf.item),
    };
  }

  // Atom: <feed><title/><entry/>...</feed>
  const atom = asObject(doc.feed);
  if (atom) {
    return {
      title: collectText(atom.title),
      base: applyXmlBase(attr(atom, "xml:base"), documentBase),
      entries: asArray(atom.entry),
    };
  }

  return null;
}

/**
 * Reads the feed as it was read before numeric references were decoded, to find the ids its items
 * had then. Returns null if there are none to decode, or if the entries can't be paired up.
 */
function readLegacyStructure(xml: string, documentUrl: string, entryCount: number): FeedStructure | null {
  if (!xml.includes("&#")) return null;
  const doc = asObject(parseXml(xml, false));
  const structure = doc ? readFeedStructure(doc, documentUrl) : null;
  return structure?.entries.length === entryCount ? structure : null;
}

/** The id an entry had before numeric references were decoded, or null if it had none. */
function legacyIdOf(entry: unknown, base: LinkBase, feedUrl: string): string | null {
  const obj = asObject(entry);
  const identity = obj ? identityOf(obj, pickLink(obj, base)) : null;
  return identity ? createItemId(feedUrl, identity) : null;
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

    // Reject malformed XML before reading it.
    if (XMLValidator.validate(input.xml) !== true) {
      return failure("parse_failed", PARSE_MESSAGE);
    }

    const doc = asObject(parseXml(input.xml));
    const documentUrl = input.baseUrl ?? input.feedUrl;
    const structure = doc ? readFeedStructure(doc, documentUrl) : null;
    if (!structure) {
      return failure("parse_failed", PARSE_MESSAGE);
    }
    const legacy = readLegacyStructure(input.xml, documentUrl, structure.entries.length);

    // Source name priority: feed title, then the user's name, then the hostname.
    const sourceName =
      cleanTitle(structure.title, SOURCE_NAME_LIMIT) ||
      cleanText(input.fallbackSourceName, SOURCE_NAME_LIMIT) ||
      hostOf(input.feedUrl) ||
      "Unknown source";

    // arXiv feeds are recognised by their address or by their title.
    const feedIsArxiv = isArxivHost(input.feedUrl) || /\barxiv\b/i.test(structure.title);

    const ctx: EntryContext = {
      feedUrl: input.feedUrl,
      base: structure.base,
      sourceName,
      feedIsArxiv,
    };

    const items: ContentItem[] = [];
    const seenIds = new Set<string>();

    for (const [index, entry] of structure.entries.entries()) {
      if (items.length >= MAX_ITEMS_PER_FEED) break;

      const entryObject = asObject(entry);
      if (!entryObject) continue;

      // One malformed entry must not stop the rest of the feed.
      let item: ContentItem | null = null;
      try {
        item = normalizeEntry(entryObject, ctx);
        const legacyId = item && legacy ? legacyIdOf(legacy.entries[index], legacy.base, input.feedUrl) : null;
        if (item && legacyId && legacyId !== item.id) item.legacyId = legacyId;
      } catch {
        item = null;
      }

      if (!item || seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      items.push(item);
    }

    return { ok: true, sourceName, items };
  } catch (error) {
    if (error instanceof DtdFoundError) return failure("parse_failed", UNSUPPORTED_MESSAGE);
    // An unexpected parser error is reported as a feed problem, not a crash.
    return failure("parse_failed", PARSE_MESSAGE);
  }
}