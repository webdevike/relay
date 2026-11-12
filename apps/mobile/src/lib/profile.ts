/**
 * The consumer profile: a managed Relay host (family assistant) lists `profile.consumer` in its
 * `welcome.features`. The phone then keeps assistants, chats and settings and hides the developer
 * surfaces (agent inbox, reviews, meetings, usage, live view, trackpad, boards, feed, studio, rooms
 * and the Home widgets that lead to them). Pure so the choice is unit-tested.
 */
import { CONSUMER_PROFILE_FEATURE } from "@relay/protocol";
import type { WidgetKind } from "@/home/widgets/layout";

export function isConsumerProfile(features: readonly string[] | undefined): boolean {
  return features?.includes(CONSUMER_PROFILE_FEATURE) === true;
}

/** The Home apps a consumer profile keeps. */
const CONSUMER_APP_KEYS: Record<string, true> = { assistants: true, settings: true };
/** The Home widget kinds a consumer profile keeps. */
const CONSUMER_WIDGET_KINDS: Partial<Record<WidgetKind, true>> = { assistants: true, apps: true };

export function appsForProfile<T extends { key: string }>(apps: readonly T[], consumer: boolean): T[] {
  return consumer ? apps.filter((app) => CONSUMER_APP_KEYS[app.key] === true) : [...apps];
}

export function widgetKindsForProfile(kinds: readonly WidgetKind[], consumer: boolean): WidgetKind[] {
  return consumer ? kinds.filter((kind) => CONSUMER_WIDGET_KINDS[kind] === true) : [...kinds];
}

export function widgetsForProfile<T extends { kind: WidgetKind }>(widgets: readonly T[], consumer: boolean): T[] {
  return consumer ? widgets.filter((widget) => CONSUMER_WIDGET_KINDS[widget.kind] === true) : [...widgets];
}

/** The widgets a consumer profile hides: kept in storage so another host brings them back. */
export function hiddenWidgets<T extends { kind: WidgetKind }>(widgets: readonly T[], consumer: boolean): T[] {
  return consumer ? widgets.filter((widget) => CONSUMER_WIDGET_KINDS[widget.kind] !== true) : [];
}
