// lib/feeds/security.test.ts
//
// Tests for the response size limit. Run with "npm test". They never use the network: fetch is
// replaced, and the address is an IP literal, so no DNS lookup happens either.

import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";
import { fetchFeedSafely, MAX_FEED_BYTES } from "@/lib/feeds/security";

const FEED_URL = "http://93.184.216.34/feed.xml";
const CHUNK_BYTES = 64 * 1024;

/** Replaces fetch with a response of `size` bytes, and records how the body is used. */
function serve(size: number, declaredLength?: number, cancel: () => void | Promise<void> = () => {}) {
  const usage = { bytesRead: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const length = Math.min(CHUNK_BYTES, size - usage.bytesRead);
        if (length === 0) return controller.close();
        usage.bytesRead += length;
        controller.enqueue(new Uint8Array(length).fill(97));
      },
      cancel() {
        usage.cancelled = true;
        return cancel();
      },
    },
    { highWaterMark: 0 }
  );
  respond(body, declaredLength);
  return usage;
}

function respond(body: ReadableStream<Uint8Array> | null, declaredLength?: number): void {
  const headers = new Headers({ "content-type": "application/rss+xml" });
  if (declaredLength !== undefined) headers.set("content-length", String(declaredLength));
  mock.method(globalThis, "fetch", async () => new Response(body, { headers }));
}

async function errorCode(): Promise<string | undefined> {
  const result = await fetchFeedSafely(FEED_URL);
  return result.ok ? undefined : result.errorCode;
}

describe("response size limit", () => {
  afterEach(() => mock.restoreAll());

  test("cancels a response that declares too large a size, without reading it", async () => {
    const usage = serve(MAX_FEED_BYTES + 1, MAX_FEED_BYTES + 1);
    assert.equal(await errorCode(), "too_large");
    assert.deepEqual(usage, { bytesRead: 0, cancelled: true });
  });

  test("still reports the size when cancelling fails", async () => {
    const usage = serve(MAX_FEED_BYTES + 1, MAX_FEED_BYTES + 1, () => Promise.reject(new Error("cancel failed")));
    assert.equal(await errorCode(), "too_large");
    assert.equal(usage.cancelled, true);
  });

  test("still reports the size when there is no body, or it is already in use", async () => {
    respond(null, MAX_FEED_BYTES + 1);
    assert.equal(await errorCode(), "too_large");

    // The body is locked after the response is made, because Response refuses a locked one.
    mock.restoreAll();
    const stream = new ReadableStream<Uint8Array>();
    const response = new Response(stream, {
      headers: { "content-type": "text/xml", "content-length": String(MAX_FEED_BYTES + 1) },
    });
    stream.getReader();
    mock.method(globalThis, "fetch", async () => response);
    assert.equal(await errorCode(), "too_large");
  });

  test("still stops reading when the size is missing or false", async () => {
    for (const declaredLength of [undefined, 10]) {
      const usage = serve(MAX_FEED_BYTES * 10, declaredLength);
      assert.equal(await errorCode(), "too_large");
      assert.deepEqual(usage, { bytesRead: MAX_FEED_BYTES + CHUNK_BYTES, cancelled: true });
      mock.restoreAll();
    }
  });

  test("accepts a response of exactly the largest size", async () => {
    serve(MAX_FEED_BYTES, MAX_FEED_BYTES);
    const result = await fetchFeedSafely(FEED_URL);
    assert.ok(result.ok);
    assert.equal(result.body.length, MAX_FEED_BYTES);
  });
});
