import { describe, expect, it } from "vitest";
import type { FeedItem } from "@relay/protocol";
import { feedMediaUri, feedTags, visibleFeed } from "./feed";

const item = (id: string, tag?: string): FeedItem => ({ id, source: "HN", title: id, why: "", url: `https://x/${id}`, ts: 1, ...(tag === undefined ? {} : { tag }) });
const items = [item("a", "3d"), item("b", "game-dev"), item("c", "3d"), item("d")];

describe("visibleFeed", () => {
  it("keeps file order and drops skipped cards", () => {
    expect(visibleFeed(items, { b: "skip", c: "like" }, null).map((i) => i.id)).toEqual(["a", "c", "d"]);
  });

  it("filters to one interest", () => {
    expect(visibleFeed(items, {}, "3d").map((i) => i.id)).toEqual(["a", "c"]);
  });
});

describe("feedTags", () => {
  it("lists each tag once, sorted, ignoring skipped cards", () => {
    expect(feedTags(items, {})).toEqual(["3d", "game-dev"]);
    expect(feedTags(items, { b: "skip" })).toEqual(["3d"]);
  });
});

describe("feedMediaUri", () => {
  it("loads an https image or video directly and host paths from the host", () => {
    expect(feedMediaUri("https://i.ytimg.com/a.jpg", null)).toBe("https://i.ytimg.com/a.jpg");
    expect(feedMediaUri("/feed/media/8cb259056a4c.jpg", "http://100.1.2.3:7817")).toBe("http://100.1.2.3:7817/feed/media/8cb259056a4c.jpg");
    expect(feedMediaUri("/feed/video?u=https%3A%2F%2Fvideo.twimg.com%2Fa.mp4", "http://100.1.2.3:7817")).toBe("http://100.1.2.3:7817/feed/video?u=https%3A%2F%2Fvideo.twimg.com%2Fa.mp4");
  });

  it("has no media for a host path while no host is connected, or for a card without one", () => {
    expect(feedMediaUri("/feed/media/8cb259056a4c.jpg", null)).toBeNull();
    expect(feedMediaUri("/feed/video?u=x", null)).toBeNull();
    expect(feedMediaUri(undefined, "http://h")).toBeNull();
  });
});
