// Token counts and cost of one model response, reported by relay-bridge on every omp
// `message_end` of an assistant message that carries usage, for the host's counters (metrics).
// Numbers only: never the message, the model's text or the prompt.
//
//   extension -> host   usage { input, output, cacheRead, cacheWrite, costUsd }
//
// The extension imports this file by relative path, so it stays free of dependencies; the host
// validates the frame with zod at its socket (agents/bridge.ts).

export interface UsageReport {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly costUsd: number;
}

/** The frame relay-bridge sends the host for one model response. */
export type UsageFrame = { readonly t: "usage" } & UsageReport;

/** Field `key` of `source` when it is a positive finite number, else 0 (missing, negative, not a number). */
function reported(source: unknown, key: string): number {
  if (typeof source !== "object" || source === null) return 0;
  const value: unknown = Reflect.get(source, key);
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * The usage frame for an omp message (`message_end`'s `event.message`): pi-ai's assistant message
 * carries `usage: { input, output, cacheRead, cacheWrite, cost: { total } }`. Null for any other
 * role, a message without usage, or one that used nothing; missing fields count as 0.
 */
export function usageReportOf(message: unknown): UsageFrame | null {
  if (typeof message !== "object" || message === null) return null;
  if (Reflect.get(message, "role") !== "assistant") return null;
  const usage: unknown = Reflect.get(message, "usage");
  if (typeof usage !== "object" || usage === null) return null;
  const report = {
    input: reported(usage, "input"),
    output: reported(usage, "output"),
    cacheRead: reported(usage, "cacheRead"),
    cacheWrite: reported(usage, "cacheWrite"),
    costUsd: reported(Reflect.get(usage, "cost"), "total"),
  };
  if (report.input + report.output + report.cacheRead + report.cacheWrite + report.costUsd === 0) return null;
  return { t: "usage", ...report };
}
