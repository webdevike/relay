import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { feedVideoAspect, feedVideoOf, isStreamedFeedVideo } from "@relay/protocol";
import { FeedService, imageOf } from "../src/feed/service";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "feed-"));
  mkdirSync(join(dir, "media"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const item = (id: string, extra: Record<string, unknown> = {}) => ({ id, source: "HN", title: id, why: "w", url: `https://x/${id}`, ts: 1, ...extra });

describe("feed images", () => {
  it("passes https, maps cached thumbnails to the host path, drops anything else", () => {
    expect(imageOf("https://i.ytimg.com/a.jpg")).toBe("https://i.ytimg.com/a.jpg");
    expect(imageOf("local:media/8cb259056a4c.jpg")).toBe("/feed/media/8cb259056a4c.jpg");
    expect(imageOf("local:media/../../etc/passwd")).toBeUndefined();
    expect(imageOf("http://insecure/a.jpg")).toBeUndefined();
    expect(imageOf("data:image/png;base64,AAAA")).toBeUndefined();
  });

  it("serves only a bare cached file name", () => {
    writeFileSync(join(dir, "media", "8cb259056a4c.jpg"), "jpg");
    const feed = new FeedService(dir);
    expect(feed.openMedia("8cb259056a4c.jpg")?.mimeType).toBe("image/jpeg");
    expect(feed.openMedia("../feed.json")).toBeNull();
    expect(feed.openMedia("missing00.jpg")).toBeNull();
  });
});

describe("feed videos", () => {
  const twimg = "https://video.twimg.com/amplify_video/2120082327795806208/vid/avc1/720x720/Hr07KH4a5wTr8BWj.mp4?tag=29";

  it("streams a video.twimg.com mp4 through the host and passes other https videos as is", () => {
    expect(feedVideoOf(twimg)).toBe(`/feed/video?u=${encodeURIComponent(twimg)}`);
    expect(feedVideoOf("https://cdn.recent.design/items/2ujlmke/0/480x270.mp4")).toBe("https://cdn.recent.design/items/2ujlmke/0/480x270.mp4");
    expect(feedVideoOf("http://insecure/a.mp4")).toBeUndefined();
    expect(feedVideoOf(undefined)).toBeUndefined();
  });

  it("lets the stream route relay only https mp4s on video.twimg.com", () => {
    expect(isStreamedFeedVideo(twimg)).toBe(true);
    expect(isStreamedFeedVideo("https://video.twimg.com/tweet_video/a.gif")).toBe(false);
    expect(isStreamedFeedVideo("http://video.twimg.com/a.mp4")).toBe(false);
    expect(isStreamedFeedVideo("https://video.twimg.com.evil.com/a.mp4")).toBe(false);
    expect(isStreamedFeedVideo("https://evil.com/video.twimg.com/a.mp4")).toBe(false);
    expect(isStreamedFeedVideo("https://user@video.twimg.com/a.mp4")).toBe(false);
    expect(isStreamedFeedVideo("https://video.twimg.com:8443/a.mp4")).toBe(false);
    expect(isStreamedFeedVideo("not a url")).toBe(false);
  });

  it("reads a video's aspect from the size its URL names", () => {
    expect(feedVideoAspect(feedVideoOf(twimg) ?? "")).toBe(1);
    expect(feedVideoAspect("https://cdn.recent.design/items/2ujlmke/0/480x270.mp4")).toBeCloseTo(16 / 9);
    expect(feedVideoAspect("https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/a.mp4")).toBe(0.5625);
    expect(feedVideoAspect("https://example.com/clip.mp4")).toBeNull();
  });
});

describe("FeedService", () => {
  it("is empty without a feed file", () => {
    expect(new FeedService(dir).snapshot()).toEqual({ generatedAt: null, items: [], acted: {} });
  });

  it("lists cards in file order, rewrites thumbnails, hides skipped ones and reports the newest action per card", () => {
    writeFileSync(
      join(dir, "feed.json"),
      JSON.stringify({ generatedAt: "t", items: [item("a", { image: "local:media/8cb259056a4c.jpg", video: "https://video.twimg.com/v/a.mp4?tag=1" }), item("b"), item("c"), { nope: true }] }),
    );
    writeFileSync(
      join(dir, "signals.jsonl"),
      [{ id: "a", action: "like" }, { id: "b", action: "skip" }, { id: "a", action: "save" }].map((s) => JSON.stringify(s)).join("\n") + "\n{torn",
    );
    const snap = new FeedService(dir).snapshot();
    expect(snap.generatedAt).toBe("t");
    expect(snap.items.map((i) => i.id)).toEqual(["a", "c"]);
    expect(snap.items[0]?.image).toBe("/feed/media/8cb259056a4c.jpg");
    expect(snap.items[0]?.video).toBe(`/feed/video?u=${encodeURIComponent("https://video.twimg.com/v/a.mp4?tag=1")}`);
    expect(snap.items[1]).not.toHaveProperty("video");
    expect(snap.acted).toEqual({ a: "save", b: "skip" });
  });

  it("appends a signal the next snapshot sees", () => {
    writeFileSync(join(dir, "feed.json"), JSON.stringify({ items: [item("a")] }));
    const feed = new FeedService(dir);
    feed.signal("a", "like", "A", "HN");
    const line = JSON.parse(readFileSync(join(dir, "signals.jsonl"), "utf8").trim()) as Record<string, unknown>;
    expect(line).toMatchObject({ id: "a", action: "like", title: "A", source: "HN" });
    expect(feed.snapshot().acted).toEqual({ a: "like" });
  });
});
