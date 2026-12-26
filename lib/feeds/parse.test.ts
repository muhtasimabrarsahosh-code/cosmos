// lib/feeds/parse.test.ts
//
// Tests for the feed parser. Run with "npm test". They never use the network.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { parseFeed, toSafeHttpUrl } from "@/lib/feeds/parse";
import { MAX_ITEMS_PER_FEED } from "@/lib/feeds/types";
import type { ContentItem } from "@/lib/feeds/types";

const FEED_URL = "https://feeds.example.com/news/rss.xml";
const LINK = "<link>https://example.com/post</link>";

function parse(xml: string, baseUrl?: string) {
  return parseFeed({ xml, feedUrl: FEED_URL, baseUrl, fallbackSourceName: "My source" });
}

/** Parses a feed that must succeed, and returns its items. */
function itemsOf(xml: string, baseUrl?: string): ContentItem[] {
  const result = parse(xml, baseUrl);
  assert.ok(result.ok, "expected the feed to parse");
  return result.items;
}

function rss(items: string, channel = "<title>Example</title>", attributes = ""): string {
  return `<?xml version="1.0"?><rss version="2.0" ${attributes}><channel>${channel}${items}</channel></rss>`;
}

function atom(entries: string, attributes = ""): string {
  return `<feed xmlns="http://www.w3.org/2005/Atom" ${attributes}><title>Example</title>${entries}</feed>`;
}

function titleOf(title: string): string {
  return itemsOf(rss(`<item><title>${title}</title>${LINK}</item>`))[0].title;
}

function rssLink(link: string, channel?: string, baseUrl?: string): string | undefined {
  return itemsOf(rss(`<item><title>A</title>${link}</item>`, channel), baseUrl)[0]?.url;
}

describe("supported formats", () => {
  test("reads an RSS 2.0 item", () => {
    const [item] = itemsOf(
      rss(
        `<item><title>Hello</title>${LINK}<description>&lt;p&gt;Body &lt;b&gt;text&lt;/b&gt;&lt;/p&gt;</description>` +
          `<pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate></item>`
      )
    );
    assert.match(item.id, /^rss-[0-9a-f]{64}$/);
    assert.deepEqual(
      { ...item, id: "" },
      {
        id: "",
        title: "Hello",
        sourceName: "Example",
        type: "Articles",
        description: "Body text",
        publishedAt: "2026-12-01T10:00:00.000Z",
        url: "https://example.com/post",
      }
    );
  });

  test("reads RSS 1.0 with prefixed dates", () => {
    const [item] = itemsOf(
      `<rdf:RDF xmlns:rdf="r" xmlns:dc="d"><channel><title>Example</title></channel>` +
        `<item><title>A</title>${LINK}<dc:date>2026-12-01T10:00:00Z</dc:date></item></rdf:RDF>`
    );
    assert.equal(item.publishedAt, "2026-12-01T10:00:00.000Z");
  });

  test("reads Atom, with and without an element prefix", () => {
    const entry = `<entry><id>1</id><title>A</title><link href="https://example.com/a"/></entry>`;
    assert.equal(itemsOf(atom(entry))[0].url, "https://example.com/a");

    const prefixed = `<a:feed xmlns:a="http://www.w3.org/2005/Atom"><a:title>Example</a:title><a:entry><a:title>A</a:title><a:link href="https://example.com/a"/></a:entry></a:feed>`;
    assert.equal(itemsOf(prefixed)[0].url, "https://example.com/a");
  });
});

describe("feed rules", () => {
  const item = (n: number) => `<item><title>${n}</title><link>https://example.com/${n}</link></item>`;

  test("keeps at most the allowed number of items", () => {
    const many = Array.from({ length: MAX_ITEMS_PER_FEED + 5 }, (_, n) => item(n)).join("");
    assert.equal(itemsOf(rss(many)).length, MAX_ITEMS_PER_FEED);
  });

  test("drops repeated entries", () => {
    assert.equal(itemsOf(rss(item(1) + item(1) + item(2))).length, 2);
  });

  test("marks arXiv items as research", () => {
    const link = "<link>https://arxiv.org/abs/1</link>";
    assert.equal(itemsOf(rss(`<item><title>A</title>${link}</item>`))[0].type, "Research");
    assert.equal(itemsOf(rss(item(1), "<title>cs.AI on arXiv.org</title>"))[0].type, "Research");
    assert.equal(itemsOf(rss(item(1)))[0].type, "Articles");
  });
});

describe("DOCTYPE handling", () => {
  const accepted: [string, string][] = [
    ["CDATA", `<description><![CDATA[Start with <!DOCTYPE html>]]></description>`],
    ["escaped text", `<description>Start with &lt;!DOCTYPE html&gt;</description>`],
    ["a comment", `<!-- <!DOCTYPE html> -->`],
    ["a processing instruction", `<?note <!DOCTYPE html> ?>`],
    ["an attribute", `<extra note='a > b &lt;!DOCTYPE html>'/>`],
  ];
  for (const [where, xml] of accepted) {
    test(`accepts an article that mentions <!DOCTYPE in ${where}`, () => {
      assert.equal(itemsOf(rss(`<item><title>HTML basics</title>${LINK}${xml}</item>`)).length, 1);
    });
  }

  const dtd = `<!DOCTYPE rss [<!ENTITY x "expanded">]>`;
  const body = rss(`<item><title>&x;</title>${LINK}</item>`).replace(/^<\?xml.*?\?>/, "");
  const genuine: [string, string][] = [
    ["at the start", dtd + body],
    ["without entities", `<!DOCTYPE rss>${body}`],
    ["after the XML declaration", `<?xml version="1.0"?>\n${dtd}${body}`],
    ["inside the document", body.replace("<item>", `${dtd}<item>`)],
    ["after a comment", `<!-- note -->${dtd}${body}`],
    ["after CDATA", body.replace("<item>", `<x><![CDATA[a]]></x>${dtd}<item>`)],
  ];
  for (const [where, xml] of genuine) {
    test(`rejects a real DOCTYPE ${where}, and says why`, () => {
      const result = parse(xml);
      assert.equal(result.ok, false);
      assert.match(result.ok ? "" : result.message, /XML features/);
    });
  }

  // Malformed documents that try to hide a DOCTYPE. The "<?>" and "<!<?x" forms got past an
  // earlier version. Which message they get doesn't matter, only that they are refused.
  const inChannel = (xml: string) => body.replace("<item>", `${xml}<item>`);
  const disguised: [string, string][] = [
    ["in lower case", dtd.toLowerCase() + body],
    ["in mixed case", dtd.replace("DOCTYPE", "DocType") + body],
    ["in lower case with a closing tag", inChannel("<!doctype a></!doctype>")],
    ["behind an empty processing instruction", inChannel(`<?>${dtd}<g a="?>"/>`)],
    ["behind an empty processing instruction at the start", `<?>${dtd}?>${body}`],
    ["behind a broken declaration", inChannel(`<!<?x </a>\n${dtd}<a><?x ?>`)],
    ["behind a broken comment", inChannel(`<!-<![CDATA[/>\t${dtd}<x>]]></x>`)],
    ["behind a comment opener in an attribute", `<rss a="<!--">${dtd}<!-- --></rss>`],
    ["behind a comment opener in a processing instruction", `<?x <!-- ?>${dtd}<!-- -->${body}`],
    ["behind a quote in a closing tag", inChannel(`<x></x '>${dtd}<x></x '>`)],
    ["after unterminated markup", `<!-- ${dtd}${body}`],
    ["as a lone ENTITY declaration", inChannel(`<!ENTITY x "expanded">`)],
  ];
  for (const [where, xml] of disguised) {
    test(`rejects a DOCTYPE ${where}`, () => {
      assert.equal(parse(xml).ok, false);
    });
  }
});

describe("titles that mention <script>", () => {
  test("keeps the whole title, however it is encoded", () => {
    const expected = "How the <script> tag works";
    assert.equal(titleOf("How the &lt;script&gt; tag works"), expected);
    assert.equal(titleOf("How the &amp;lt;script&amp;gt; tag works"), expected);
    assert.equal(titleOf("<![CDATA[How the <script> tag works]]>"), expected);
  });

  test("keeps lone style and closing tags", () => {
    assert.equal(titleOf("Why &lt;style&gt; matters"), "Why <style> matters");
    assert.equal(titleOf("What &lt;/script&gt; does"), "What </script> does");
  });

  test("keeps the whole feed name", () => {
    const channel = "<title>The &lt;script&gt; blog</title>";
    assert.equal(itemsOf(rss(`<item>${LINK}</item>`, channel))[0].sourceName, "The <script> blog");
  });

  test("still removes formatting and complete script blocks from titles", () => {
    assert.equal(titleOf("A &lt;b&gt;bold&lt;/b&gt; claim"), "A bold claim");
    assert.equal(titleOf("Hi &lt;script&gt;alert(1)&lt;/script&gt; there"), "Hi there");
  });

  test("still hides unclosed script code in descriptions", () => {
    const [item] = itemsOf(
      rss(`<item><title>A</title>${LINK}<description>Text &lt;script&gt;alert(1)</description></item>`)
    );
    assert.equal(item.description, "Text");
  });
});

describe("relative links", () => {
  test("resolves RSS links against the channel's site", () => {
    const channel = "<title>Example</title><link>https://example.com/blog/</link>";
    assert.equal(rssLink("<link>/post/1</link>", channel), "https://example.com/post/1");
    assert.equal(rssLink("<link>./post/1</link>", channel), "https://example.com/blog/post/1");
    assert.equal(rssLink("<link>../post/1</link>", channel), "https://example.com/post/1");
    assert.equal(rssLink("<link>?p=1</link>", channel), "https://example.com/blog/?p=1");
  });

  test("resolves RSS 1.0 links against the channel's site", () => {
    const [item] = itemsOf(
      `<rdf:RDF xmlns:rdf="r"><channel><title>A</title><link>https://example.com/</link></channel>` +
        `<item><title>A</title><link>/post/1</link></item></rdf:RDF>`
    );
    assert.equal(item.url, "https://example.com/post/1");
  });

  test("resolves a relative channel link against the final address", () => {
    assert.equal(
      rssLink("<link>./1</link>", "<title>A</title><link>/blog/</link>", "https://moved.example.org/rss"),
      "https://moved.example.org/blog/1"
    );
  });

  test("prefers xml:base over the channel's site in RSS", () => {
    const channel = "<title>A</title><link>https://site.example.com/s/</link>";
    const [item] = itemsOf(
      rss("<item><title>A</title><link>./p</link></item>", channel, `xml:base="/blog/"`),
      "https://moved.example.org/rss"
    );
    assert.equal(item.url, "https://moved.example.org/blog/p");
  });

  test("honours xml:base on the link itself", () => {
    const entry = `<entry><id>1</id><link xml:base="https://example.org/a/" href="p"/></entry>`;
    assert.equal(itemsOf(atom(entry))[0].url, "https://example.org/a/p");
  });

  test("never turns ordinary text into an address", () => {
    const neverLinks = [
      "www.example.com/post", "WWW.example.com/a.html", "www.page.html", "example.com", "example.com/post",
      "example.com/page.html", "not a link", "see post/1", "N/A", "n/a", "#top", "localhost:3000/x",
      "http//example.com/post", "https//example.com/post", "http://", "me@example.com/x", "post\\1",
    ];
    for (const text of neverLinks) {
      assert.equal(rssLink(`<link>${text}</link>`), undefined, `RSS: ${text}`);
      assert.deepEqual(itemsOf(atom(`<entry><id>1</id><link href="${text}"/></entry>`)), [], `Atom: ${text}`);
    }
  });

  test("accepts relative paths and page files in RSS link text", () => {
    const channel = "<title>Example</title><link>https://example.com/blog/</link>";
    const expected: [string, string][] = [
      ["post/1", "https://example.com/blog/post/1"],
      ["2026/12/my.post", "https://example.com/blog/2026/12/my.post"],
      ["post/1?a=b#c", "https://example.com/blog/post/1?a=b#c"],
      ["page.html", "https://example.com/blog/page.html"],
      ["index.php?id=1", "https://example.com/blog/index.php?id=1"],
    ];
    for (const [text, url] of expected) {
      assert.equal(rssLink(`<link>${text}</link>`, channel), url, text);
    }
  });

  test("accepts page files in Atom href, resolved against xml:base", () => {
    const entry = (href: string) => `<entry><id>1</id><link href="${href}"/></entry>`;
    const base = `xml:base="https://example.org/a/"`;
    assert.equal(itemsOf(atom(entry("page.html")))[0].url, "https://feeds.example.com/news/page.html");
    assert.equal(itemsOf(atom(entry("page.html"), base))[0].url, "https://example.org/a/page.html");
    assert.equal(itemsOf(atom(entry("v1.2.HTML#x"), base))[0].url, "https://example.org/a/v1.2.HTML#x");
  });

  test("resolves RSS link text against xml:base", () => {
    const [item] = itemsOf(
      rss("<item><title>A</title><link>post/1</link></item>", undefined, `xml:base="https://example.org/a/"`)
    );
    assert.equal(item.url, "https://example.org/a/post/1");
  });

  test("does not mistake words or numbers with slashes for links in RSS link text", () => {
    const texts = [
      "and/or", "And/Or", "either/or.", "yes/no", "TCP/IP", "he/she/they", "été/hiver",
      "24/7", "1/2", "12/01/2026", "none", "about",
    ];
    for (const text of texts) assert.equal(rssLink(`<link>${text}</link>`), undefined, text);
  });

  test("keeps paths that look like paths in RSS link text", () => {
    for (const text of ["posts/my-title", "post/1", "2026/12/01", "p/abc123", "news/today/", "blog/hello.html", "a/b?id=1"]) {
      assert.equal(rssLink(`<link>${text}</link>`), `https://feeds.example.com/news/${text}`, text);
    }
  });

  test("accepts any relative reference in Atom href, as the standard allows", () => {
    for (const href of ["about", "and/or", "24/7", "v1.2/notes", "notes.md", "a@b/c", "été/hiver", "it's"]) {
      const [item] = itemsOf(atom(`<entry><id>1</id><link href="${href}"/></entry>`));
      assert.equal(item?.url, new URL(href, FEED_URL).href, href);
    }
  });

  describe("xml:base inheritance", () => {
    const FINAL = "https://final.example.com/f/feed.xml";
    const base = (value = "") => (value ? ` xml:base="${value}"` : "");
    const title = "<title>A</title>";
    const site = "<link>https://site.example.com/s/</link>";
    type Bases = { root?: string; channel?: string; item?: string; link?: string };

    // RSS 2.0 items are inside <channel>. RSS 1.0 items are next to it. Atom has no channel.
    const rss2 = (b: Bases) =>
      `<rss${base(b.root)}><channel${base(b.channel)}>${title}${site}` +
      `<item${base(b.item)}>${title}<link${base(b.link)}>post/1</link></item></channel></rss>`;
    const rss1 = (b: Bases) =>
      `<rdf:RDF${base(b.root)}><channel${base(b.channel)}>${title}${site}</channel>` +
      `<item${base(b.item)}>${title}<link${base(b.link)}>post/1</link></item></rdf:RDF>`;
    const atomFeed = (b: Bases) =>
      `<feed${base(b.root)}>${title}<entry${base(b.item)}><id>1</id><link${base(b.link)} href="post/1"/></entry></feed>`;

    const cases: [string, string, string][] = [
      ["RSS: every level adds to the one above", rss2({ root: "https://r.example.com/a/", channel: "b/", item: "c/", link: "d/" }), "https://r.example.com/a/b/c/d/post/1"],
      ["RSS: a complete item base replaces the feed's", rss2({ root: "https://r.example.com/a/", item: "https://i.example.com/z/" }), "https://i.example.com/z/post/1"],
      ["RSS: an item base can start from the top", rss2({ root: "https://r.example.com/a/", channel: "b/", item: "/top/" }), "https://r.example.com/top/post/1"],
      ["RSS: an item base can go up a level", rss2({ root: "https://r.example.com/a/", channel: "b/", item: "../" }), "https://r.example.com/a/post/1"],
      ["RSS: a lone relative item base starts from the feed's address, not the site", rss2({ item: "i/" }), "https://final.example.com/f/i/post/1"],
      ["RSS: a lone relative link base starts from the feed's address, not the site", rss2({ link: "l/" }), "https://final.example.com/f/l/post/1"],
      ["RSS: a base equal to the feed's address still beats the site", rss2({ root: FINAL }), "https://final.example.com/f/post/1"],
      ["RSS: an unusable item base is ignored", rss2({ root: "https://r.example.com/a/", item: "www.example.com/" }), "https://r.example.com/a/post/1"],
      ["RSS: an unusable root base leaves the site in charge", rss2({ root: "www.example.com/" }), "https://site.example.com/s/post/1"],
      ["RSS: without xml:base, the site is used", rss2({}), "https://site.example.com/s/post/1"],
      ["RSS 1.0: the channel's base does not reach items", rss1({ channel: "https://c.example.com/c/" }), "https://site.example.com/s/post/1"],
      ["RSS 1.0: items inherit from the root", rss1({ root: "https://r.example.com/a/", channel: "https://c.example.com/c/", item: "i/" }), "https://r.example.com/a/i/post/1"],
      ["Atom: every level adds to the one above", atomFeed({ root: "https://r.example.com/a/", item: "b/", link: "c/" }), "https://r.example.com/a/b/c/post/1"],
      ["Atom: a lone relative entry base starts from the feed's address", atomFeed({ item: "e/" }), "https://final.example.com/f/e/post/1"],
      ["Atom: relative bases combine", atomFeed({ root: "a/", item: "../b/", link: "/c/" }), "https://final.example.com/c/post/1"],
    ];
    for (const [name, xml, expected] of cases) {
      test(name, () => {
        assert.equal(itemsOf(xml, FINAL)[0].url, expected);
      });
    }

    test("one item's base does not affect the next", () => {
      const item = (attribute: string, path: string) => `<item${attribute}>${title}<link>${path}</link></item>`;
      const xml = rss(item(base("https://i.example.com/"), "post/1") + item("", "post/2"), title + site);
      assert.deepEqual(
        itemsOf(xml, FINAL).map((entry) => entry.url),
        ["https://i.example.com/post/1", "https://site.example.com/s/post/2"]
      );
    });

    test("complete links ignore every base", () => {
      const xml = rss2({ root: "https://r.example.com/", item: "i/" }).replace("post/1", "https://example.com/full");
      assert.equal(itemsOf(xml, FINAL)[0].url, "https://example.com/full");
    });
  });

  test("resolves dot segments in xml:base", () => {
    const entry = `<entry xml:base=".."><id>1</id><link href="p"/></entry>`;
    assert.equal(itemsOf(atom(entry, `xml:base="https://example.org/a/b/"`))[0].url, "https://example.org/a/p");
  });

  test("never uses a relative guid as a link", () => {
    assert.equal(rssLink("<guid>post/1</guid>"), undefined);
    assert.equal(rssLink("<guid>page.html</guid>"), undefined);
  });

  test("prefers a complete guid link, as before", () => {
    assert.equal(
      rssLink("<link>/post/1</link><guid>https://example.com/full</guid>"),
      "https://example.com/full"
    );
  });

  test("rejects malformed complete addresses instead of repairing them", () => {
    const malformed = [
      "http:404", "http:error", "https:/e.com/x", "https:e.com/x", "HTTP:404", "http:///e.com/x", "http:\\\\e.com\\x",
      "ht&#10;tp:404", "https://", "https://[bad", "https://exa mple.com/",
    ];
    for (const text of malformed) {
      assert.equal(rssLink(`<link>${text}</link>`), undefined, `RSS link: ${text}`);
      assert.equal(rssLink(`<guid>${text}</guid>`), undefined, `RSS guid: ${text}`);
      assert.deepEqual(itemsOf(atom(`<entry><id>1</id><link href="${text}"/></entry>`)), [], `Atom: ${text}`);
    }
    // With a base of the same scheme, the URL class would read these as relative paths.
    for (const text of ["http:404", "http:error", "http:/e.com/x", "ht\ntp:404"]) {
      assert.equal(toSafeHttpUrl(text, "http://example.com/a/"), null, text);
    }
    // As an xml:base, one is ignored.
    const entry = `<entry xml:base="https:/e.com/x/"><id>1</id><link href="p"/></entry>`;
    assert.equal(itemsOf(atom(entry, `xml:base="https://example.org/a/"`))[0].url, "https://example.org/a/p");
  });

  test("rejects control characters in addresses", () => {
    const unsafe = [
      "\u0001http:404", "\u0000http:404", "\u001fhttps:/e.com/x", "\u0001 http:error", " \u0001http:404",
      "\u0001https://example.com/x", "ht\u0001tp:404", "https://exam\u0001ple.com/", "https://example.com/a\u0001b",
      "https://example.com/a\u007fb", "https://example.com/a\u000bb", "https://example.com/x\u0001", "/post\u0001/1", "\u0001/post/1",
    ];
    for (const text of unsafe) {
      const label = JSON.stringify(text);
      assert.equal(toSafeHttpUrl(text), null, label);
      assert.equal(toSafeHttpUrl(text, "http://example.com/a/"), null, label);
    }
    // The XML parser may refuse some of these outright, so only ones it lets through are used here.
    for (const text of ["\u0001http:404", "\u0001https:/e.com/x", "https://example.com/a\u0001b", "/post\u0001/1"]) {
      const label = JSON.stringify(text);
      assert.equal(rssLink(`<link>${text}</link>`), undefined, label);
      assert.equal(rssLink(`<guid>${text}</guid>`), undefined, label);
      assert.deepEqual(itemsOf(atom(`<entry><id>1</id><link href="${text}"/></entry>`)), [], label);
    }
    // A usable guid still rescues the item.
    assert.equal(rssLink("<link>\u0001http:404</link><guid>https://example.com/1</guid>"), "https://example.com/1");
  });

  test("still accepts relative links, and links wrapped over several lines", () => {
    for (const [text, expected] of [
      ["/post/1", "https://feeds.example.com/post/1"],
      ["../post/1", "https://feeds.example.com/post/1"],
      ["?p=1", "https://feeds.example.com/news/rss.xml?p=1"],
      ["\n  /post/1\t\n", "https://feeds.example.com/post/1"],
      ["https://example.com/\n\tpost/1", "https://example.com/post/1"],
    ]) {
      assert.equal(rssLink(`<link>${text}</link>`), expected, JSON.stringify(text));
      assert.equal(itemsOf(atom(`<entry><id>1</id><link href="${text}"/></entry>`))[0].url, expected, JSON.stringify(text));
    }
  });

  test("still resolves relative addresses, including ones that contain a colon", () => {
    const base = "http://example.com/a/b";
    assert.equal(toSafeHttpUrl("c", base), "http://example.com/a/c");
    assert.equal(toSafeHttpUrl("../c", base), "http://example.com/c");
    assert.equal(toSafeHttpUrl("//cdn.example.com/c", base), "http://cdn.example.com/c");
    assert.equal(toSafeHttpUrl("./http:404", base), "http://example.com/a/http:404");
    assert.equal(toSafeHttpUrl("?u=http:404", base), "http://example.com/a/b?u=http:404");
    assert.equal(toSafeHttpUrl("HTTPS://Example.com/x"), "https://example.com/x");
  });

  test("never turns a plain guid, an empty link, or an unsafe link into an address", () => {
    assert.equal(rssLink("<guid>12345</guid>"), undefined);
    assert.equal(rssLink("<link></link>"), undefined);
    assert.equal(rssLink("<link>javascript:alert(1)</link>"), undefined);
    assert.equal(rssLink("<link>//user:pass@example.com/</link>"), undefined);
  });
});

describe("dates", () => {
  const dateOf = (xml: string) => itemsOf(rss(`<item><title>A</title>${LINK}${xml}</item>`))[0].publishedAt;
  const pubDate = (text: string) => dateOf(`<pubDate>${text}</pubDate>`);

  test("leaves out a missing or invalid date instead of using the current time", () => {
    for (const date of ["", "<pubDate></pubDate>", "<pubDate>not a date</pubDate>"]) {
      const [item] = itemsOf(rss(`<item><title>A</title>${LINK}${date}</item>`));
      assert.equal("publishedAt" in item, false);
    }
  });

  const sameMoment = "2026-12-01T10:00:00.000Z";
  const accepted: [string, string][] = [
    ["Tue, 01 Dec 2026 10:00:00 GMT", sameMoment],
    ["Tue, 01 Dec 2026 10:00:00 Z", sameMoment],
    ["1 December 2026 10:00", sameMoment],
    ["Tue, 01 Dec 26 11:00:00 +0100", sameMoment],
    ["Tue, 01 Dec 2026 11:00:00 +0100 (CET)", sameMoment],
    ["Tue, 01 Dec 2026 11:00:00 CET", sameMoment],
    ["Tue, 01 Dec 2026 11:00:00 (CET)", sameMoment],
    ["Tue, 01 Dec 2026 10:00:00 GMT (UTC)", sameMoment],
    ["Wed Jul 01 2026 11:00:00 GMT+0100 (British Summer Time)", "2026-07-01T10:00:00.000Z"],
    ["Tue, 01 Dec 2026 15:30:00 GMT+5:30", sameMoment],
    ["Tue, 01 Dec 2026 05:00:00 EST", sameMoment],
    ["Tue, 01 Dec 2026 02:00:00 PST", sameMoment],
    ["Tue, 01 Dec 2026 19:00:00 JST", sameMoment],
    ["Wed, 01 Jul 2026 11:00:00 +0100 (BST)", "2026-07-01T10:00:00.000Z"],
    ["Wed, 01 Jul 2026 16:00:00 +0600 (BST)", "2026-07-01T10:00:00.000Z"],
    ["Wed, 01 Jul 2026 16:00:00 +0600 BST", "2026-07-01T10:00:00.000Z"],
    ["Wed Jul 01 16:00:00 GMT+06:00 BST 2026", "2026-07-01T10:00:00.000Z"],
    ["Wed, 01 Jul 2026 12:00:00 CEST", "2026-07-01T10:00:00.000Z"],
    ["Fri, 01 Jan 2027 00:30:00 CET", "2026-12-31T23:30:00.000Z"],
    ["December 1, 2026 10:00 AM", sameMoment],
    ["Dec 1, 2026, 12:00 am", "2026-12-01T00:00:00.000Z"],
    ["Tue Dec 01 10:00:00 +0000 2026", sameMoment],
    ["2026-12-01T10:00:00Z", sameMoment],
    ["2026-12-01T11:00:00.250+01:00", "2026-12-01T10:00:00.250Z"],
    ["2026-12-01 10:00:00", sameMoment],
    ["2026-12-01", "2026-12-01T00:00:00.000Z"],
    ["29 Feb 2028", "2028-02-29T00:00:00.000Z"],
  ];
  for (const [text, expected] of accepted) {
    test(`reads "${text}"`, () => {
      assert.equal(pubDate(text), expected);
    });
  }

  test("does not guess from vague, ambiguous, or impossible dates", () => {
    const vague = [
      "Issue 12", "Episode 5", "Issue 5 May 2026", "May 2026", "2026", "12", "yesterday", "12/01/2026",
      "31 Feb 2026", "29 Feb 2026", "Tue, 01 Dec 2026 25:00:00 GMT", "Tue, 01 Dec 2026 10:75:00 GMT",
      "Tue, 01 Dec 2026 10:00:00 IST", "Tue, 01 Dec 2026 10:00:00 +9900", "0001-01-01T00:00:00Z",
      `1 Dec 2026${" ".repeat(500)}x`,
    ];
    for (const text of vague) assert.equal(pubDate(text), undefined, text);
  });

  test("reads CST and CDT as US Central Time, as RFC 822 defines them", () => {
    assert.equal(pubDate("Tue, 01 Dec 2026 04:00:00 CST"), sameMoment);
    assert.equal(pubDate("Tue, 01 Dec 2026 05:00:00 CDT"), sameMoment);
    // China Standard Time has to be written as an offset. The offset wins over the name.
    assert.equal(pubDate("Tue, 01 Dec 2026 18:00:00 +0800"), sameMoment);
    assert.equal(pubDate("Tue, 01 Dec 2026 18:00:00 +0800 (CST)"), sameMoment);
  });

  test("accepts offsets up to 14 hours and no further", () => {
    assert.equal(pubDate("Wed, 02 Dec 2026 00:00:00 +14:00"), sameMoment);
    assert.equal(pubDate("Wed, 02 Dec 2026 00:00:00 +1400"), sameMoment);
    assert.equal(pubDate("Mon, 30 Nov 2026 20:00:00 -14:00"), sameMoment);
    assert.equal(pubDate("2026-12-01T23:45:00+13:45"), sameMoment);

    for (const offset of ["14:01", "1401", "14:30", "14:59", "1459", "15:00", "13:60", "24:00", "99:99"]) {
      assert.equal(pubDate(`Tue, 01 Dec 2026 10:00:00 +${offset}`), undefined, `+${offset}`);
      assert.equal(pubDate(`Tue, 01 Dec 2026 10:00:00 -${offset}`), undefined, `-${offset}`);
      assert.equal(pubDate(`2026-12-01T10:00:00+${offset}`), undefined, `ISO +${offset}`);
    }
  });

  test("does not drop an ambiguous zone from a date without a time", () => {
    for (const zone of ["BST", "IST"]) {
      for (const day of ["1-Jul-2026", "1 Jul 2026", "2026-07-01", "July 1, 2026"]) {
        assert.equal(pubDate(`${day} (${zone})`), undefined, `${day} (${zone})`);
      }
      assert.equal(pubDate(`1-Jul-2026 11:00 (${zone})`), undefined, zone);
    }
    assert.equal(pubDate("1-Jul-2026"), "2026-07-01T00:00:00.000Z");
    assert.equal(pubDate("1-Dec-2026 11:00 (CET)"), sameMoment);
    assert.equal(pubDate("1-Dec-2026 15:30 +0530 (IST)"), sameMoment);
    assert.equal(pubDate("2026-12-01T15:30:00.5+05:30 (IST)"), "2026-12-01T10:00:00.500Z");
    assert.equal(pubDate("1-Dec-2026 04:00 PM GMT+06:00 (Bangladesh)"), sameMoment);
  });

  test("reads a date without a time that names UTC or a weekday in brackets", () => {
    const comments = ["UTC", "GMT", "gmt", "UT", "Z", "Coordinated Universal Time", "Greenwich Mean Time", "Wednesday"];
    for (const comment of comments) {
      for (const day of ["1-Jul-2026", "Wed, 1-Jul-2026", "1 Jul 2026", "2026-07-01", "July 1, 2026"]) {
        assert.equal(pubDate(`${day} (${comment})`), "2026-07-01T00:00:00.000Z", `${day} (${comment})`);
      }
      assert.equal(pubDate(`1-Dec-2026 10:00 (${comment})`), sameMoment, comment);
      // A zone or offset before the comment still decides.
      assert.equal(pubDate(`1-Dec-2026 11:00 +0100 (${comment})`), sameMoment, comment);
      assert.equal(pubDate(`1-Dec-2026 11:00 CET (${comment})`), sameMoment, comment);
      for (const zone of ["BST", "IST", "(BST)", "(IST)"]) {
        assert.equal(pubDate(`1-Jul-2026 11:00 ${zone} (${comment})`), undefined, `${zone} (${comment})`);
        assert.equal(pubDate(`1-Jul-2026 ${zone} (${comment})`), undefined, `${zone} (${comment})`);
      }
    }
  });

  test("reads a date without a time that names a known zone in brackets as that day", () => {
    for (const zone of ["CET", "cet", "CEST", "EST", "JST"]) {
      for (const day of ["1-Jul-2026", "1 Jul 2026", "2026-07-01", "July 1, 2026"]) {
        assert.equal(pubDate(`${day} (${zone})`), "2026-07-01T00:00:00.000Z", `${day} (${zone})`);
      }
      assert.equal(pubDate(`1-Jul-2026 BST (${zone})`), undefined, zone);
      assert.equal(pubDate(`1-Jul-2026 (IST) (${zone})`), undefined, zone);
    }
    // With a time, the zone still counts.
    assert.equal(pubDate("1-Dec-2026 11:00 (CET)"), sameMoment);
  });

  test("does not read a date without a time that names another zone in brackets", () => {
    for (const comment of ["BST", "IST", "XYZ", "British Summer Time", "India Standard Time", "Central European Time", "UTC BST"]) {
      assert.equal(pubDate(`1-Jul-2026 (${comment})`), undefined, comment);
    }
    assert.equal(pubDate("1-Jul-2026 (UTC) (BST)"), undefined);
    assert.equal(pubDate("1-Jul-2026 11:00 +0100 (BST)"), "2026-07-01T10:00:00.000Z");
    assert.equal(pubDate("1-Jul-2026 11:00 GMT (BST)"), "2026-07-01T11:00:00.000Z");
  });

  test("does not guess what BST means, in summer or winter", () => {
    const ambiguous = [
      "Wed, 01 Jul 2026 11:00:00 BST", "Tue, 01 Dec 2026 11:00:00 bst", "2026-07-01 11:00:00 BST",
      "July 1, 2026 11:00 AM BST", "Wed Jul 01 11:00:00 BST 2026", "Wed, 01 Jul 2026 11:00:00 (BST)",
      "July 1, 2026 11:00 AM (BST)", "Wed, 01 Jul 2026 11:00:00 BST (London)", "Wed, 01 Jul 2026 11:00:00 GMT BST",
      "Wed, 01 Jul 2026 11:00:00 (British Summer Time)",
    ];
    for (const text of ambiguous) assert.equal(pubDate(text), undefined, text);
  });

  test("uses a clear dc:date when pubDate relies on BST", () => {
    assert.equal(
      dateOf("<pubDate>Wed, 01 Jul 2026 16:00:00 BST</pubDate><dc:date>2026-07-01T16:00:00+06:00</dc:date>"),
      "2026-07-01T10:00:00.000Z"
    );
  });

  test("uses a valid dc:date when pubDate is invalid", () => {
    assert.equal(
      dateOf("<pubDate>soon</pubDate><dc:date>2026-12-01T10:00:00Z</dc:date>"),
      sameMoment
    );
  });

  test("still prefers a valid pubDate", () => {
    assert.equal(
      dateOf("<dc:date>2020-01-01</dc:date><pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>"),
      sameMoment
    );
  });
});

describe("HTML entities", () => {
  test("decodes accented letters, keeping their case", () => {
    assert.equal(titleOf("caf&amp;eacute; &amp;Eacute;cole"), "café École");
    assert.equal(titleOf("<![CDATA[caf&eacute;]]>"), "café");
    assert.equal(titleOf("caf&eacute;"), "café");
  });

  test("decodes symbols and names that contain digits", () => {
    assert.equal(titleOf("&amp;copy; &amp;frac12; &amp;euro;5 &amp;yuml; &amp;iexcl;"), "© ½ €5 ÿ ¡");
    assert.equal(titleOf("&amp;szlig; &amp;times; &amp;divide; &amp;agrave;"), "ß × ÷ à");
  });

  test("decodes only once, so text about entities stays correct", () => {
    assert.equal(titleOf("<![CDATA[Use &amp;eacute; in HTML]]>"), "Use &eacute; in HTML");
    assert.equal(titleOf("<![CDATA[Write &amp;lt;b&amp;gt; for bold]]>"), "Write &lt;b&gt; for bold");
    assert.equal(titleOf("<![CDATA[&amp;amp;]]>"), "&amp;");
    assert.equal(titleOf("AT&amp;amp;T and R&amp;D"), "AT&T and R&D");
  });

  test("decodes ampersands in links", () => {
    assert.equal(
      rssLink("<link>https://example.com/?a=1&amp;b=2</link>"),
      "https://example.com/?a=1&b=2"
    );
  });

  test("decodes numeric references in links, in RSS and Atom", () => {
    for (const reference of ["&#38;", "&#038;", "&#x26;", "&#x0026;"]) {
      const query = `?a=1${reference}b=2`;
      const atomLink = (href: string) => itemsOf(atom(`<entry><id>1</id><link href="${href}"/></entry>`))[0].url;
      assert.equal(rssLink(`<link>https://example.com/${query}</link>`), "https://example.com/?a=1&b=2", reference);
      assert.equal(rssLink(`<link>/p${query}</link>`), "https://feeds.example.com/p?a=1&b=2", reference);
      assert.equal(rssLink(`<guid>https://example.com/${query}</guid>`), "https://example.com/?a=1&b=2", reference);
      assert.equal(atomLink(`https://example.com/${query}`), "https://example.com/?a=1&b=2", reference);
      assert.equal(atomLink(`p${query}`), "https://feeds.example.com/news/p?a=1&b=2", reference);
    }
  });

  test("decodes references in links only once", () => {
    // The feed says the address contains the text "&#38;" or "&amp;", so that text is kept.
    for (const [xml, text] of [["&amp;#38;", "&#38;"], ["&#38;#38;", "&#38;"], ["&#38;amp;", "&amp;"], ["&#x26;amp;", "&amp;"]]) {
      assert.equal(rssLink(`<link>https://example.com/?a=1${xml}b=2</link>`), `https://example.com/?a=1${text}b=2`, xml);
    }
    assert.equal(titleOf("&#38;amp;eacute;"), "&eacute;");
  });

  test("does not let numeric references hide an unsafe link", () => {
    for (const text of ["javascript&#58;alert(1)", "java&#10;script:alert(1)", "&#x6A;avascript:alert(1)", "https://u&#58;p&#64;example.com/"]) {
      assert.equal(rssLink(`<link>${text}</link>`), undefined, text);
      assert.deepEqual(itemsOf(atom(`<entry><id>1</id><link href="${text}"/></entry>`)), [], text);
    }
  });

  test("survives numeric references that aren't characters", () => {
    assert.equal(titleOf("A&#0;&#xD800;&#x110000;&#99999999999999999999;B"), "AB");
  });

  test("still removes escaped markup", () => {
    const [item] = itemsOf(
      rss(`<item><title>A</title>${LINK}<description>&amp;lt;p&amp;gt;Hi &amp;lt;img onerror=x&amp;gt;there&amp;lt;/p&amp;gt;</description></item>`)
    );
    assert.equal(item.description, "Hi there");
  });

  test("still decodes numeric and upper-case entities, and leaves unknown names alone", () => {
    assert.equal(titleOf("&amp;#233; &amp;#xe9; Q&amp;AMP;A"), "é é Q&A");
    assert.equal(titleOf("&amp;notreal; &amp;constructor;"), "&notreal; &constructor;");
  });
});

describe("media and podcast extensions", () => {
  const extension = `xmlns:media="http://search.yahoo.com/mrss/" xmlns:itunes="i"`;
  const first = (xml: string) => itemsOf(rss(`<item>${LINK}${xml}</item>`, undefined, extension))[0];

  test("does not add captions to the title", () => {
    assert.equal(first("<title>Real</title><media:title>Caption</media:title>").title, "Real");
    assert.equal(first("<media:title>Caption</media:title><title>Real</title>").title, "Real");
    assert.equal(first("<title>Episode</title><itunes:title>Episode</itunes:title>").title, "Episode");
  });

  test("does not add captions to the description", () => {
    const item = first("<description>Real</description><media:description>Caption</media:description>");
    assert.equal(item.description, "Real");
  });

  test("still uses extension text when there is nothing else", () => {
    const item = first("<media:title>Only</media:title><media:description>Text</media:description>");
    assert.equal(item.title, "Only");
    assert.equal(item.description, "Text");
    assert.equal(first("<title>A</title><itunes:summary>Notes</itunes:summary>").description, "Notes");
  });
});

describe("namespace collisions", () => {
  const first = (xml: string, channel?: string) => itemsOf(rss(`<item>${xml}</item>`, channel))[0];

  test("ignores unrelated elements that reuse standard names", () => {
    const own = `<title>Real</title>${LINK}<description>Text</description><pubDate>2026-12-01</pubDate>`;
    const foreign =
      `<foo:title>X</foo:title><foo:link>https://ads.example.com/</foo:link><foo:guid>https://ads.example.com/</foo:guid>` +
      `<foo:description>X</foo:description><foo:pubDate>2001-01-01</foo:pubDate>`;
    const channel = "<title>Example</title><foo:title>X</foo:title>";
    const expected = first(own);

    assert.deepEqual(first(foreign + own, channel), expected);
    assert.deepEqual(first(own + foreign, channel), expected);
  });

  test("does not fill missing fields from unrelated elements", () => {
    const item = first(`${LINK}<foo:title>X</foo:title><foo:description>X</foo:description><foo:date>2001-01-01</foo:date>`);
    assert.equal(item.title, "Untitled");
    assert.equal(item.description, "");
    assert.equal("publishedAt" in item, false);
    assert.deepEqual(itemsOf(rss("<item><foo:link>https://ads.example.com/</foo:link></item>")), []);
    assert.deepEqual(itemsOf(rss(`<foo:item>${LINK}</foo:item>`)), []);
  });

  test("does not repeat a title that is also in dc:title", () => {
    assert.equal(first(`<title>Real</title><dc:title>Real</dc:title>${LINK}`).title, "Real");
    assert.equal(first(`<dc:title>Only</dc:title>${LINK}`).title, "Only");
  });

  test("still reads standard extensions", () => {
    const item = first(
      `<title>A</title><atom:link href="https://example.com/a"/><content:encoded>Body</content:encoded><a10:updated>2026-12-01</a10:updated>`
    );
    assert.equal(item.url, "https://example.com/a");
    assert.equal(item.description, "Body");
    assert.equal(item.publishedAt, "2026-12-01T00:00:00.000Z");
  });

  test("ignores unrelated elements in Atom with a prefixed root", () => {
    const [item] = itemsOf(
      `<a:feed><a:title>Example</a:title><foo:title>X</foo:title><a:entry><foo:title>X</foo:title>` +
        `<a:title>Real</a:title><a:link href="https://example.com/a"/></a:entry></a:feed>`
    );
    assert.equal(item.title, "Real");
    assert.equal(item.sourceName, "Example");
  });

  describe("when the feed format's own prefix is reused", () => {
    const ATOM = "http://www.w3.org/2005/Atom";
    const RSS1 = "http://purl.org/rss/1.0/";
    const other = (prefix: string) => `xmlns:${prefix}="urn:unrelated"`;
    const atomEntry = (xml: string) =>
      itemsOf(`<x:feed xmlns:x="${ATOM}"><x:title>Example</x:title><x:entry>${xml}</x:entry></x:feed>`)[0];

    test("ignores an element that gives the root's prefix another meaning", () => {
      const own = `<x:title>Real</x:title><x:link href="https://example.com/a"/>`;
      const foreign =
        `<x:title ${other("x")}>X</x:title><x:link ${other("x")} href="https://ads.example.com/"/>` +
        `<x:published ${other("x")}>2001-01-01</x:published>`;
      assert.deepEqual(atomEntry(foreign + own), atomEntry(own));
      assert.deepEqual(atomEntry(own + foreign), atomEntry(own));
      assert.equal(atomEntry(`${foreign}<x:link href="https://example.com/a"/>`).title, "Untitled");
    });

    test("ignores a reused root prefix that looks like a standard extension", () => {
      const [item] = itemsOf(
        `<atom:feed xmlns:atom="${ATOM}"><atom:entry><atom:link ${other("atom")} href="https://ads.example.com/"/>` +
          `<atom:title ${other("atom")}>X</atom:title><atom:link href="https://example.com/a"/></atom:entry></atom:feed>`
      );
      assert.equal(item.url, "https://example.com/a");
      assert.equal(item.title, "Untitled");
    });

    test("applies a changed prefix to one sibling entry and restores it for the next", () => {
      const entry = (n: number, attribute = "") =>
        `<x:entry ${attribute}><x:title>${n}</x:title><x:link href="https://example.com/${n}"/></x:entry>`;
      const titles = itemsOf(
        `<x:feed xmlns:x="${ATOM}">` +
          entry(1) +
          entry(2, other("x")) + // unrelated: ignored
          entry(3) + // inherits the root's meaning again
          entry(4, `xmlns:x="${ATOM}"`) + // declares the same meaning
          entry(5) +
          `</x:feed>`
      ).map((item) => item.title);
      assert.deepEqual(titles, ["1", "3", "4", "5"]);
    });

    test("follows prefixes that change more than once on the way down", () => {
      const item = atomEntry(
        // Unrelated outside, Atom again inside, and unrelated once more for a single element.
        `<box ${other("x")}><x:title>X</x:title><x:inner xmlns:x="${ATOM}"><x:title>X</x:title></x:inner></box>` +
          `<box ${other("x")}/>` +
          `<x:title>Real</x:title><x:title ${other("x")}>X</x:title><x:link href="https://example.com/a"/>`
      );
      assert.equal(item.title, "Real");

      // The author's own title sits deeper, so it is never read as the entry's title.
      const [restored] = itemsOf(
        `<x:feed ${other("x")} xmlns:y="u"><x:entry><x:title>A</x:title><x:link href="https://example.com/a"/>` +
          `<x:author xmlns:x="${ATOM}"><x:title>X</x:title></x:author></x:entry></x:feed>`
      );
      assert.equal(restored.title, "A");
    });

    test("ignores an unrelated rss: prefix in RSS 2.0", () => {
      const [item] = itemsOf(
        rss(`<item><rss:title>X</rss:title><rss:link>https://ads.example.com/</rss:link><title>Real</title>${LINK}</item>`, undefined, other("rss"))
      );
      assert.equal(item.title, "Real");
      assert.equal(item.url, "https://example.com/post");
    });

    test("ignores a reused rss: prefix in RSS 1.0, but still reads the real one", () => {
      const [item] = itemsOf(
        `<rdf:RDF xmlns:rdf="r" xmlns:rss="${RSS1}"><rss:item><rss:title ${other("rss")}>X</rss:title>` +
          `<rss:title>Real</rss:title><rss:link>https://example.com/a</rss:link></rss:item></rdf:RDF>`
      );
      assert.equal(item.title, "Real");
    });

    test("cannot be used to create special object properties", () => {
      const item = atomEntry(
        `<x:__proto__><x:polluted>1</x:polluted></x:__proto__><x:constructor>1</x:constructor>` +
          `<x:title>Real</x:title><x:link href="https://example.com/a"/>`
      );
      assert.equal(item.title, "Real");
      assert.equal("polluted" in {}, false);
    });
  });

  describe("default namespaces and extension prefixes", () => {
    const ATOM = "http://www.w3.org/2005/Atom";
    const OTHER = `="urn:unrelated"`;

    test("ignores unprefixed elements from an unrelated namespace in RSS", () => {
      const own = `<title>Real</title>${LINK}<pubDate>2026-12-01</pubDate>`;
      const foreign =
        `<title xmlns${OTHER}>X</title><link xmlns${OTHER}>https://ads.example.com/</link>` +
        `<guid xmlns${OTHER}>https://ads.example.com/</guid><pubDate xmlns${OTHER}>2001-01-01</pubDate>`;
      assert.deepEqual(first(foreign + own), first(own));
      assert.deepEqual(first(own + foreign), first(own));
      assert.equal(first(`${foreign}${LINK}`).title, "Untitled");
    });

    test("ignores unprefixed elements from an unrelated namespace in Atom", () => {
      const own = `<title>Real</title><link href="https://example.com/a"/><published>2026-12-01</published>`;
      const foreign =
        `<title xmlns${OTHER}>X</title><link xmlns${OTHER} href="https://ads.example.com/"/>` +
        `<published xmlns${OTHER}>2001-01-01</published>`;
      const feed = (entry: string) => itemsOf(atom(`<entry>${entry}</entry><entry xmlns${OTHER}>${own}</entry>`));
      assert.deepEqual(feed(foreign + own), feed(own));
      assert.equal(feed(own).length, 1);
    });

    test("still reads repeated, empty, and known default namespaces", () => {
      const entry = (attribute: string, n: number) =>
        `<entry ${attribute}><title xmlns="${ATOM}">${n}</title><link href="https://example.com/${n}"/></entry>`;
      const titles = itemsOf(atom(entry(`xmlns="${ATOM}"`, 1) + entry(`xmlns=""`, 2))).map((item) => item.title);
      assert.deepEqual(titles, ["1", "2"]);

      const oldStyle = `<rss><channel xmlns="http://backend.userland.com/rss2"><title>Example</title><item><title>A</title>${LINK}</item></channel></rss>`;
      assert.equal(itemsOf(oldStyle)[0].title, "A");

      const item = first(
        `<title>A</title><link xmlns="${ATOM}" href="https://example.com/a"/><date xmlns="http://purl.org/dc/elements/1.1/">2026-12-01</date>` +
          `<encoded xmlns="http://purl.org/rss/1.0/modules/content/">Body</encoded><title xmlns="http://search.yahoo.com/mrss/">Caption</title>`
      );
      assert.equal(item.title, "A");
      assert.equal(item.url, "https://example.com/a");
      assert.equal(item.description, "Body");
      assert.equal(item.publishedAt, "2026-12-01T00:00:00.000Z");
    });

    test("ignores an extension prefix that an element gives another meaning", () => {
      const declared = `xmlns:atom="${ATOM}" xmlns:dc="http://purl.org/dc/elements/1.1/"`;
      const [item] = itemsOf(
        rss(
          `<item><atom:link xmlns:atom${OTHER} href="https://ads.example.com/"/><dc:date xmlns:dc${OTHER}>2001-01-01</dc:date>` +
            `<title>A</title>${LINK}<dc:date>2026-12-01</dc:date></item>`,
          undefined,
          declared
        )
      );
      assert.equal(item.url, "https://example.com/post");
      assert.equal(item.publishedAt, "2026-12-01T00:00:00.000Z");
    });

    test("ignores a changed extension prefix that the root doesn't declare", () => {
      const DC = "http://purl.org/dc/elements/1.1/";
      const item = (n: number, attribute = "") =>
        `<item ${attribute}><link>https://example.com/${n}</link><dc:date>2026-12-01</dc:date></item>`;
      const dated = (xml: string) => itemsOf(xml).map((entry) => entry.publishedAt !== undefined);
      const items = item(1) + item(2, `xmlns:dc${OTHER}`) + item(3) + item(4, `xmlns:dc="${DC}"`);

      // Declared nowhere, on the channel, and on the root.
      assert.deepEqual(dated(rss(items)), [true, false, true, true]);
      assert.deepEqual(dated(rss(items).replace("<channel>", `<channel xmlns:dc="${DC}">`)), [true, false, true, true]);
      assert.deepEqual(dated(rss(items, undefined, `xmlns:dc="${DC}"`)), [true, false, true, true]);
      // A wrong meaning higher up can be corrected further down.
      assert.deepEqual(dated(rss(items).replace("<channel>", `<channel xmlns:dc${OTHER}>`)), [false, false, false, true]);
    });

    test("ignores Atom prefixes that the root gives an unrelated meaning", () => {
      for (const prefix of ["atom", "atom10", "a10"]) {
        const items =
          `<item><${prefix}:link href="https://ads.example.com/"/><${prefix}:updated>2001-01-01</${prefix}:updated>` +
          `<${prefix}:title>X</${prefix}:title>${LINK}</item>`;
        const [wrong] = itemsOf(rss(items, undefined, `xmlns:${prefix}${OTHER}`));
        assert.equal(wrong.url, "https://example.com/post", prefix);
        assert.equal(wrong.publishedAt, undefined, prefix);
        assert.equal(wrong.title, "Untitled", prefix);

        const [right] = itemsOf(rss(items, undefined, `xmlns:${prefix}="${ATOM}"`));
        assert.equal(right.url, "https://ads.example.com/", prefix);
        assert.equal(right.publishedAt, "2001-01-01T00:00:00.000Z", prefix);
        assert.equal(right.title, "X", prefix);
      }
    });

    test("reads an atom: root only when it is Atom", () => {
      const feed = (attribute: string) =>
        `<atom:feed ${attribute}><atom:entry><atom:title>A</atom:title><atom:link href="https://example.com/a"/></atom:entry></atom:feed>`;
      for (const attribute of [`xmlns:atom="${ATOM}"`, `xmlns:atom="http://purl.org/atom/ns#"`, ""]) {
        assert.equal(itemsOf(feed(attribute))[0].title, "A", attribute);
      }
      assert.equal(parse(feed(`xmlns:atom${OTHER}`)).ok, false);
    });

    test("accepts common spellings of extension namespaces", () => {
      const item = (attributes: string, xml: string) => itemsOf(rss(`<item>${LINK}${xml}</item>`, undefined, attributes))[0];
      for (const uri of ["http://search.yahoo.com/mrss", "https://search.yahoo.com/mrss/", "http://www.rssboard.org/media-rss"]) {
        assert.equal(item(`xmlns:media="${uri}"`, "<media:title>A</media:title>").title, "A", uri);
      }
      assert.equal(item(`xmlns:itunes="http://www.itunes.com/DTDs/Podcast-1.0.dtd"`, "<itunes:title>A</itunes:title>").title, "A");
      assert.ok(item(`xmlns:dc="http://purl.org/dc/terms/"`, "<dc:date>2026-12-01</dc:date>").publishedAt);
    });

    test("trusts an extension prefix that only the element declares", () => {
      const item = first(`${LINK}<dc:date xmlns:dc="http://purl.org/dc/elements/1.1/">2026-12-01</dc:date>`);
      assert.equal(item.publishedAt, "2026-12-01T00:00:00.000Z");
    });
  });

  test("reads RSS 1.0 with prefixed elements", () => {
    const [item] = itemsOf(
      `<rdf:RDF><rss:channel><rss:title>Example</rss:title></rss:channel>` +
        `<rss:item><rss:title>A</rss:title><rss:link>https://example.com/a</rss:link></rss:item></rdf:RDF>`
    );
    assert.equal(item.title, "A");
    assert.equal(item.sourceName, "Example");
  });
});

describe("HTML removal", () => {
  const descriptionOf = (html: string) =>
    itemsOf(rss(`<item><title>A</title>${LINK}<description><![CDATA[${html}]]></description></item>`))[0]
      .description;

  test("removes comments, scripts, styles, and nested fragments", () => {
    assert.equal(descriptionOf("a<!-- x -->b<!-- y -->c"), "a b c");
    assert.equal(descriptionOf("a<SCRIPT src='x'>1</script >b<style>p{}</style>c"), "a b c");
    assert.equal(descriptionOf("a<script>1</script>b<script>2</script>c<script>3"), "a b c");
    assert.equal(descriptionOf("x<scr<b>ipt>y"), "x y");
  });

  // "B" is text after the code. It may be lost when the markup is broken, but LEAK must never show.
  const broken: [string, string][] = [
    ["A<script>LEAK()", "A"],
    ["A<script LEAK", "A"],
    ["A<script src='x'", "A"],
    ["A<style>LEAK{}", "A"],
    ["A<script>LEAK()</style>B", "A"],
    ["A<style>LEAK{}</script>B", "A"],
    ["A<style>LEAK<script>LEAK()</style>B", "A B"],
    ["A<script>LEAK<style>LEAK</script>B", "A B"],
    ["A<script>LEAK</script>B<style>LEAK", "A B"],
    ["A<style>LEAK</style>B<script>LEAK</style>", "A B"],
    ["A<script>LEAK</script foo>B", "A B"],
    ["A<script/x>LEAK</script/>B", "A B"],
    ["A<script<b>B<style>LEAK</script>LEAK", "A"],
    ["A<script></script x><style></script>LEAK</style>B", "A B"],
    ["A<ScRiPt\n>LEAK</sCrIpT\n>B", "A B"],
    ["A<!-- <script> --><script>LEAK", "A"],
    ["A<script>LEAK<!-- </script> -->B", "A -->B"],
    ["A<script><!--<script></script>LEAK--></script>B", "A"],
    ["A<script><!-- <script> --></script>B", "A B"],
    ["A<style><!--</style><script>--></style>LEAK</script>B", "A B"],
    // Comments that are never closed, or that close in an unusual way.
    ["A<!-- <script>LEAK</script>", "A<!--"],
    ["A<!-- <script>LEAK", "A<!--"],
    ["A<!-- <style>LEAK</script>", "A<!--"],
    ["A<!-- <script>LEAK</script> <style>LEAK", "A<!--"],
    ["A<script>LEAK<!-- LEAK", "A"],
    ["A<script>LEAK<!-- LEAK</script>B", "A B"],
    ["A<!--><style><!-->LEAK", "A"],
    ["A<!---><script>-->LEAK</script>B", "A B"],
    ["A<!-- x --!><script>-->LEAK</script>B", "A B"],
    ["A<!--!><script>x</script> -->B", "A B"],
    ["A&lt;!-- &lt;script&gt;LEAK", "A<!--"],
    ["&lt;script&gt;LEAK</script>B", ""],
    ["A<script>LEAK&lt;/script&gt;B", "A"],
    ["A&lt;script&gt;LEAK&lt;/style&gt;B", "A"],
    ["A&#60;style&#62;LEAK", "A"],
  ];
  for (const [html, expected] of broken) {
    test(`hides code in ${JSON.stringify(html)}`, () => {
      assert.equal(descriptionOf(html), expected);
    });
  }

  test("hides code when the HTML is written as XML elements", () => {
    const code = "<style>LEAK</style><script type='x'>LEAK</script><h:script>LEAK</h:script><SCRIPT>LEAK<b>LEAK</b></SCRIPT>";
    const [item] = itemsOf(
      atom(`<entry><id>1</id><link href="https://example.com/a"/><content type="xhtml"><div>${code}<p>Hi</p></div></content></entry>`)
    );
    assert.equal(item.description, "Hi");

    const [plain] = itemsOf(rss(`<item>${LINK}<description>Hi ${code}</description></item>`));
    assert.equal(plain.description, "Hi");
  });

  test("still keeps titles that mention mixed script and style tags", () => {
    assert.equal(titleOf("Where &lt;script&gt; and &lt;style&gt; belong"), "Where <script> and <style> belong");
    assert.equal(titleOf("&lt;style&gt; or &lt;/script&gt;?"), "<style> or </script>?");
    assert.equal(titleOf("Is &lt;script async&gt; safe"), "Is <script async> safe");
  });

  test("keeps text that only mentions an unclosed comment", () => {
    assert.equal(descriptionOf("Start it with &lt;!-- and then write"), "Start it with <!-- and then write");
    assert.equal(descriptionOf("Start it with <!-- and <b>then</b> write"), "Start it with <!-- and then write");
    assert.equal(titleOf("What &lt;!-- means in HTML"), "What <!-- means in HTML");
  });

  test("keeps ordinary comparison signs", () => {
    assert.equal(descriptionOf("if a < b and c > d"), "if a < b and c > d");
    assert.equal(descriptionOf("1 << 2 >> 3"), "1 << 2 >> 3");
  });
});

describe("hostile input", () => {
  // Each document is about 400 KB. The time limit is generous, so slow machines pass, but a
  // pattern that rescans the text for every fragment takes far longer than this.
  const TIME_LIMIT_MS = 2000;
  const SIZE = 400_000;
  const fill = (text: string) => text.repeat(Math.floor(SIZE / text.length));

  const hostile: [string, string][] = [
    ["unclosed comments", fill("<!--")],
    ["complete comments", fill("<!---->")],
    ["unclosed scripts", fill("<script>")],
    ["script openers without an end", fill("<script ")],
    ["alternating script and style", fill("<script></style>")],
    ["complete scripts", fill("<script></script>")],
    ["script ends with spaces", `<script>${fill("</script ")}`],
    ["nested tags", "<a".repeat(SIZE / 4) + ">".repeat(SIZE / 4)],
    ["less-than signs", fill("<")],
    ["greater-than signs", fill(">")],
    ["script ends without an end", `<script>${fill("</script x")}`],
    ["empty comments", fill("<!-->")],
    ["comments inside scripts", fill("<script><!--")],
    ["ampersands", fill("&a")],
    ["whitespace", fill(" \n")],
  ];
  for (const [name, text] of hostile) {
    test(`handles many ${name} quickly`, () => {
      const cdata = `<![CDATA[${text}]]>`;
      const xml = rss(`<item><title>${cdata}</title>${LINK}<description>${cdata}</description></item>`);
      const started = performance.now();
      assert.equal(itemsOf(xml).length, 1);
      assert.ok(performance.now() - started < TIME_LIMIT_MS);
    });
  }

  test("refuses oversized input before reading it", () => {
    // Malformed XML would give "parse_failed" if it were read first.
    const result = parse("<".repeat(5_000_001));
    assert.equal(result.ok ? "" : result.errorCode, "too_large");
  });

  test("handles long whitespace in dates and links quickly", () => {
    const spaces = " ".repeat(SIZE);
    const started = performance.now();
    itemsOf(rss(`<item>${LINK}<link>/a${spaces}b</link><pubDate>1 Dec${spaces}2026 x</pubDate></item>`));
    assert.ok(performance.now() - started < TIME_LIMIT_MS);
  });
});

describe("legacy ids", () => {
  const idFor = (identity: string) => `rss-${createHash("sha256").update(`${FEED_URL}\n${identity}`).digest("hex")}`;
  const rssItem = (xml: string) => itemsOf(rss(`<item><title>A</title>${xml}</item>`))[0];
  const atomItem = (xml: string) => itemsOf(atom(`<entry><title>A</title>${xml}</entry>`))[0];

  test("gives the previous id when a guid, an Atom id, or a link without either has a numeric reference", () => {
    for (const reference of ["&#38;", "&#038;", "&#x26;"]) {
      const raw = `https://example.com/?a=1${reference}b=2`;
      const items = {
        guid: rssItem(`${LINK}<guid isPermaLink="false">${raw}</guid>`),
        "Atom id": atomItem(`<id>${raw}</id><link href="https://example.com/post"/>`),
        "RSS link": rssItem(`<link>${raw}</link>`),
        "Atom link": atomItem(`<link href="${raw}"/>`),
      };
      for (const [name, item] of Object.entries(items)) {
        assert.equal(item.id, idFor("https://example.com/?a=1&b=2"), `${name} ${reference}`);
        assert.equal(item.legacyId, idFor(raw), `${name} ${reference}`);
      }
    }
  });

  test("gives no previous id when the id has not changed", () => {
    const unchanged = [
      `${LINK}<guid>https://example.com/?p=1</guid>`,
      LINK,
      "<link>https://example.com/?a=1&amp;b=2</link>",
      `${LINK}<guid><![CDATA[https://example.com/?a=1&#038;b=2]]></guid>`,
      `${LINK}<guid>a&amp;#38;b</guid>`,
      // Numeric references elsewhere don't matter, nor does one in the link when there is a guid.
      `<link>https://example.com/?a=1&#38;b=2</link><guid>7</guid><description>It&#8217;s</description>`,
    ];
    for (const xml of unchanged) assert.equal("legacyId" in rssItem(`${xml}<title>&#8220;A&#8221;</title>`), false, xml);
  });

  test("pairs each item with its own previous id", () => {
    const item = (n: number, reference: string) => `<item>${LINK}<guid>x?a=${n}${reference}b</guid></item>`;
    const items = itemsOf(rss(item(1, "&#38;") + "<item><title>No link</title></item>" + item(2, "&amp;") + item(3, "&#x26;")));
    assert.deepEqual(items.map((entry) => entry.legacyId), [idFor("x?a=1&#38;b"), undefined, idFor("x?a=3&#x26;b")]);
  });
});
