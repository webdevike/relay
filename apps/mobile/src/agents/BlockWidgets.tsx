/**
 * The design-system leaves of the ```ui catalogue (button, table, progress, list, code, quote,
 * avatar, timeline). Each wires its spec to primitives in `src/ui/`; layout only.
 */
import { useContext } from "react";
import { View } from "react-native";
import { routeReply } from "@/boards/assistantSend";
import { useSendToAssistant } from "@/boards/TileSend";
import { openWidgetUrl } from "@/lib/links";
import { spacing } from "@/theme";
import { agentPortrait, useAssistantStore } from "@/state/assistant";
import { Avatar } from "@/ui/Avatar";
import { BreathingPortrait } from "@/ui/BreathingPortrait";
import { BlockQuote } from "@/ui/BlockQuote";
import { Button, type ButtonVariant } from "@/ui/Button";
import { CheckMark } from "@/ui/CheckMark";
import { DataTable, type DataCell, type DataColumn } from "@/ui/DataTable";
import { ListItem } from "@/ui/ListItem";
import { ProgressBar } from "@/ui/ProgressBar";
import { Text } from "@/ui/Text";
import { TimelineItem } from "@/ui/TimelineItem";
import { CodeBlock } from "./CodeBlock";
import { useDropSrc } from "./dropSrc";
import { buttonEnabled, pressButton } from "./openui";
import { useOpenUIRuntime } from "./OpenUIRuntime";
import { toneColor } from "./tone";
import { useWidgetActions } from "./WidgetActions";
import { GRID_BUTTON_HEIGHT, GridCellContext } from "./widgetLayout";
import type {
  AvatarSpec,
  ButtonSpec,
  CodeSpec,
  ListSpec,
  ProgressSpec,
  QuoteSpec,
  TableSpec,
  TimelineSpec,
} from "./widget";
import { parseAssistantAvatar } from "./widget";

const buttonVariant: Record<ButtonSpec["variant"], ButtonVariant> = {
  primary: "primary",
  secondary: "secondary",
  subtle: "ghost",
};

/** A `url` opens externally; a `reply` goes to the session as its next turn, so with no session
 * to reply to the button is disabled, unless it names an assistant (`agent`): then it goes to that
 * assistant's thread from anywhere, a board included. An `action` (```openui) runs on the fence's
 * runtime first and then opens or sends whatever its steps hand back. Subtle buttons default to a
 * muted label. In a grid cell the button is a touch-target-tall key that fills the cell. */
export function ButtonWidget({ spec }: { spec: ButtonSpec }) {
  const actions = useWidgetActions();
  const runtime = useOpenUIRuntime();
  const sendToAssistant = useSendToAssistant();
  const inGrid = useContext(GridCellContext);
  return (
    <Button
      label={spec.label}
      variant={buttonVariant[spec.variant]}
      height={inGrid ? GRID_BUTTON_HEIGHT : undefined}
      tone={
        spec.tone !== undefined
          ? toneColor[spec.tone]
          : spec.variant === "subtle"
            ? "textMuted"
            : undefined
      }
      disabled={!buttonEnabled(spec, runtime, actions !== null)}
      onPress={() => {
        const { reply, agent, url } = pressButton(spec, runtime);
        if (reply !== undefined)
          routeReply(reply, agent, { session: actions?.reply ?? null, assistant: sendToAssistant });
        if (url !== undefined) openWidgetUrl(url);
      }}
    />
  );
}

export function TableWidget({ spec }: { spec: TableSpec }) {
  const columns = spec.columns.map((column): DataColumn =>
    typeof column === "string"
      ? { label: column, align: "left" }
      : { label: column.label, align: column.align ?? "left" },
  );
  const rows = spec.rows.map((row) =>
    row.map((cell): DataCell =>
      typeof cell === "string"
        ? { text: cell }
        : typeof cell === "number"
          ? { text: String(cell) }
          : {
              text: cell.text,
              color: cell.tone === undefined ? undefined : toneColor[cell.tone],
              bold: cell.bold,
              url: cell.url,
              icon: cell.icon,
            },
    ),
  );
  return (
    <View style={{ gap: spacing.xs }}>
      {spec.title !== undefined && <Text variant="label">{spec.title}</Text>}
      <DataTable columns={columns} rows={rows} />
    </View>
  );
}

export function ProgressWidget({ spec }: { spec: ProgressSpec }) {
  const fraction = spec.value / spec.max;
  return (
    <View style={{ gap: spacing.xs }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: spacing.sm }}>
        <Text variant="label" style={{ flex: 1 }} numberOfLines={1}>
          {spec.label ?? ""}
        </Text>
        <Text variant="caption" color="textMuted" tabular>
          {`${Math.round(fraction * 100)}%`}
        </Text>
      </View>
      <ProgressBar fraction={fraction} tone={toneColor[spec.tone]} />
      {spec.caption !== undefined && (
        <Text variant="caption" color="textMuted">
          {spec.caption}
        </Text>
      )}
    </View>
  );
}

/** Check marks are static here: they report state, they don't toggle it. */
export function ListWidget({ spec }: { spec: ListSpec }) {
  const numbered = spec.style === "number";
  return (
    <View style={{ gap: spacing.xs }}>
      {spec.items.map((item, i) => {
        const { text, caption, checked } = typeof item === "string" ? { text: item } : item;
        const done = spec.style === "check" && checked === true;
        return (
          <ListItem
            key={i}
            markerWidth={spec.style === "bullet" ? 16 : 24}
            marker={
              spec.style === "check" ? (
                <View style={{ paddingTop: 2 }}>
                  <CheckMark checked={done} size={16} />
                </View>
              ) : (
                <Text color="textMuted" tabular={numbered}>
                  {numbered ? `${i + 1}.` : "•"}
                </Text>
              )
            }
          >
            <Text
              color={done ? "textMuted" : "text"}
              style={done ? { textDecorationLine: "line-through" } : undefined}
            >
              {text}
            </Text>
            {caption !== undefined && (
              <Text variant="caption" color="textMuted">
                {caption}
              </Text>
            )}
          </ListItem>
        );
      })}
    </View>
  );
}

export function CodeWidget({ spec }: { spec: CodeSpec }) {
  return (
    <View style={{ gap: spacing.xs }}>
      {spec.title !== undefined && <Text variant="label">{spec.title}</Text>}
      <CodeBlock code={spec.code} lang={spec.language ?? null} />
    </View>
  );
}

export function QuoteWidget({ spec }: { spec: QuoteSpec }) {
  return (
    <BlockQuote>
      <Text>{spec.text}</Text>
      {spec.cite !== undefined && (
        <Text variant="caption" color="textMuted">
          {spec.cite}
        </Text>
      )}
    </BlockQuote>
  );
}

export function AvatarWidget({ spec }: { spec: AvatarSpec }) {
  // `relay://assistant/<id>/avatar` draws that assistant's own portrait; drop paths resolve
  // against the connected host, and until then (or with no photo) initials show.
  const assistant = spec.src === undefined ? null : parseAssistantAvatar(spec.src);
  const agents = useAssistantStore((s) => s.agents);
  const [uri] = useDropSrc(spec.src === undefined || assistant !== null ? [] : [spec.src]);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.md }}>
      {assistant !== null ? (
        <BreathingPortrait
          name={spec.name}
          portrait={agentPortrait(agents, assistant)}
          size={36}
          working={false}
        />
      ) : (
        <Avatar name={spec.name} uri={uri} />
      )}
      <View style={{ flex: 1, gap: 2 }}>
        <Text variant="label" style={{ fontWeight: "600" }} numberOfLines={1}>
          {spec.name}
        </Text>
        {spec.subtitle !== undefined && (
          <Text variant="caption" color="textMuted" numberOfLines={2}>
            {spec.subtitle}
          </Text>
        )}
      </View>
    </View>
  );
}

export function TimelineWidget({ spec }: { spec: TimelineSpec }) {
  const active = spec.items.reduce((last, item, i) => (item.tone === undefined ? last : i), -1);
  return (
    <View>
      {spec.items.map((item, i) => (
        <TimelineItem
          key={i}
          title={item.title}
          time={item.time}
          text={item.text}
          color={item.tone === undefined ? undefined : toneColor[item.tone]}
          active={i <= active}
          lineActive={i < active}
          last={i === spec.items.length - 1}
        />
      ))}
    </View>
  );
}
