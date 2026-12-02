import { ActionSheetIOS, Share } from "react-native";
import { copyText } from "./clipboard";
import { openExternal } from "./links";

/** An http(s) link: the only kind the link menu and the `"app"` link title act on. */
export function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

let showing = false;

/**
 * The long-press menu on a web link: Open (what a tap does), Open in App (hands the URL to iOS, so
 * a universal link opens its app, GitHub, Linear, Slack, and anything else Safari), Copy Link and
 * Share. Not a web link, or a menu already up (a held link inside a bubble can ask twice): nothing.
 */
export function showLinkMenu(url: string, open: () => void): void {
  if (!isWebUrl(url) || showing) return;
  showing = true;
  const actions: { label: string; run: () => void }[] = [
    { label: "Open", run: open },
    { label: "Open in App", run: () => { openExternal(url); } },
    { label: "Copy Link", run: () => { void copyText(url); } },
    { label: "Share…", run: () => { Share.share({ url }).catch(() => undefined); } },
  ];
  ActionSheetIOS.showActionSheetWithOptions(
    { title: url, options: [...actions.map((a) => a.label), "Cancel"], cancelButtonIndex: actions.length },
    (index) => {
      showing = false;
      actions[index]?.run();
    },
  );
}

/** `onHold` for a `ui/Holdable` around a link that `open`s `url`: its menu, or none for a non-web URL. */
export function linkHold(url: string, open: () => void): (() => void) | undefined {
  return isWebUrl(url) ? () => { showLinkMenu(url, open); } : undefined;
}
