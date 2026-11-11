/**
 * TEMPORARY measurement harness (not shipped): `relay:///eva?agent=nova&memtest=1` scrolls the
 * thread from the newest row to the oldest and back, twice, in screen-sized steps, and writes the
 * Hermes heap stats at each turn to Documents/memtest.json (read with devicectl).
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import type { FlatList, NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { File, Paths } from "expo-file-system";

const STEP = 900;
const TICK_MS = 50;
const STILL_TICKS = 40;

interface Metrics {
  offset: number;
  content: number;
  viewport: number;
}

function heap(): Record<string, number> {
  const internal = (globalThis as { HermesInternal?: { getInstrumentedStats?: () => Record<string, number> } }).HermesInternal;
  const stats = internal?.getInstrumentedStats?.() ?? {};
  const keep = ["js_heapSize", "js_allocatedBytes", "js_externalBytes", "js_numGCs", "js_mallocSizeEstimate", "js_vaSize"];
  return Object.fromEntries(keep.filter((key) => key in stats).map((key) => [key, Math.round((stats[key] ?? 0) / 2 ** 20)]));
}

export function useMemTest<T>(enabled: boolean, listRef: RefObject<FlatList<T> | null>, rows: number) {
  const metrics = useRef<Metrics>({ offset: 0, content: 0, viewport: 0 });
  const [phase, setPhase] = useState(enabled ? "waiting" : "");
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const log: unknown[] = [];
    const mark = (what: string): void => {
      setPhase(what);
      log.push({ at: new Date().toISOString(), what, rows: rowsRef.current, content: Math.round(metrics.current.content), heapMB: heap() });
      try {
        new File(Paths.document, "memtest.json").write(JSON.stringify(log, null, 1));
      } catch {
        // measurement only
      }
    };
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    void (async () => {
      await sleep(8000);
      mark("start");
      let offset = 0;
      for (let pass = 1; pass <= 2 && !cancelled; pass += 1) {
        let still = 0;
        while (!cancelled && still < STILL_TICKS) {
          const max = Math.max(0, metrics.current.content - metrics.current.viewport);
          const next = Math.min(offset + STEP, max);
          still = next <= offset + 1 ? still + 1 : 0;
          offset = next;
          listRef.current?.scrollToOffset({ offset, animated: false });
          await sleep(TICK_MS);
        }
        mark(`pass ${String(pass)} at oldest`);
        while (!cancelled && offset > 0) {
          offset = Math.max(0, offset - STEP);
          listRef.current?.scrollToOffset({ offset, animated: false });
          await sleep(TICK_MS);
        }
        await sleep(3000);
        mark(`pass ${String(pass)} at newest`);
      }
      mark("done");
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, listRef]);

  const observe = (event: NativeSyntheticEvent<NativeScrollEvent>): void => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    metrics.current = { offset: contentOffset.y, content: contentSize.height, viewport: layoutMeasurement.height };
  };
  return { phase, observe };
}
