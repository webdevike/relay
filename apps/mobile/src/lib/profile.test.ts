import { describe, expect, it } from "vitest";
import { appsForProfile, hiddenWidgets, isConsumerProfile, widgetKindsForProfile, widgetsForProfile } from "./profile";
import { WIDGET_KINDS, DEFAULT_WIDGETS } from "@/home/widgets/layout";

const apps = ["assistants", "inbox", "reviews", "meetings", "usage", "screen", "trackpad", "boards", "feed", "studio", "rooms", "settings"].map((key) => ({ key }));

describe("consumer profile", () => {
  it("is on only for a host that lists profile.consumer", () => {
    expect(isConsumerProfile(["query", "profile.consumer"])).toBe(true);
    expect(isConsumerProfile(["profile.consumer.advanced"])).toBe(false);
    expect(isConsumerProfile([])).toBe(false);
    expect(isConsumerProfile(undefined)).toBe(false);
  });

  it("keeps assistants and settings and hides the developer apps", () => {
    expect(appsForProfile(apps, true).map((app) => app.key)).toEqual(["assistants", "settings"]);
    expect(appsForProfile(apps, false)).toHaveLength(apps.length);
  });

  it("keeps the assistants and apps widgets, and the rest stay stored", () => {
    expect(widgetKindsForProfile(WIDGET_KINDS, true)).toEqual(["assistants", "apps"]);
    expect(widgetKindsForProfile(WIDGET_KINDS, false)).toEqual([...WIDGET_KINDS]);
    expect(widgetsForProfile(DEFAULT_WIDGETS, true).map((w) => w.kind)).toEqual(["assistants", "apps"]);
    expect(hiddenWidgets(DEFAULT_WIDGETS, true).map((w) => w.kind)).toEqual(["catchup", "usage", "inbox"]);
    expect(hiddenWidgets(DEFAULT_WIDGETS, false)).toEqual([]);
  });
});
