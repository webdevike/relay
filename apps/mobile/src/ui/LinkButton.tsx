import { Pressable } from "react-native";
import { SymbolView } from "expo-symbols";
import { useColors } from "@/theme";
import { Text } from "@/ui/Text";
import { IconButton } from "@/ui/IconButton";
import { openWidgetUrl } from "@/lib/links";
import { linkHold } from "@/lib/linkMenu";
import { Holdable } from "@/ui/Holdable";

export interface LinkButtonProps {
  url: string;
  label?: string | undefined;
  variant?: "text" | "icon" | undefined;
  tone?: "default" | "overlay" | undefined;
}

/** Shared external-link affordance for widgets: inline text link, icon, or overlay icon button.
 * Holding a web link opens its menu (`lib/linkMenu.ts`: Open in App and the rest). */
export function LinkButton({ url, label, variant = "text", tone = "default" }: LinkButtonProps) {
  const colors = useColors();
  const open = () => {
    openWidgetUrl(url);
  };
  const hold = linkHold(url, open);
  if (variant === "icon") {
    if (tone === "overlay") {
      return (
        <Holdable onHold={hold}>
          <IconButton symbol="safari" onPress={open} tone="overlay" />
        </Holdable>
      );
    }
    return (
      <Holdable onHold={hold}>
        <Pressable
          hitSlop={10}
          onPress={open}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <SymbolView name="arrow.up.right.square" size={18} tintColor={colors.accent} />
        </Pressable>
      </Holdable>
    );
  }
  return (
    <Holdable onHold={hold}>
      <Pressable
        hitSlop={8}
        onPress={open}
        style={({ pressed }) => ({ alignSelf: "flex-start", opacity: pressed ? 0.6 : 1 })}
      >
        <Text variant="caption" color="accent">{`${label ?? "Open"} ↗`}</Text>
      </Pressable>
    </Holdable>
  );
}
