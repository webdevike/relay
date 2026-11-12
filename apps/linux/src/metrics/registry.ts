// A tiny Prometheus registry: counters, gauges (set, or computed at scrape time) and histograms,
// rendered in the text exposition format (version 0.0.4). Label names are fixed per metric and
// every label value is escaped, but the values themselves must already come from bounded sets:
// callers sanitize (metrics/relay.ts) so no free text ever becomes a label.

type Labels<L extends string> = Readonly<Record<L, string>>;

/** Escapes a label value for the text format: backslash, double quote and newline. */
export function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function formatValue(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}

function labelText(names: readonly string[], values: readonly string[], extra?: string): string {
  const parts = names.map((name, i) => `${name}="${escapeLabel(values[i] ?? "")}"`);
  if (extra !== undefined) parts.push(extra);
  return parts.length === 0 ? "" : `{${parts.join(",")}}`;
}

interface Metric {
  render(): string;
}

abstract class Family<L extends string> implements Metric {
  protected readonly series = new Map<string, { readonly values: string[] }>();

  constructor(
    readonly name: string,
    protected readonly help: string,
    protected readonly labelNames: readonly L[],
    private readonly type: "counter" | "gauge" | "histogram",
  ) {}

  protected key(labels: Labels<L>): { key: string; values: string[] } {
    const values = this.labelNames.map((name) => labels[name]);
    return { key: JSON.stringify(values), values };
  }

  protected header(): string {
    return `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} ${this.type}\n`;
  }

  abstract render(): string;
}

export class Counter<L extends string = never> extends Family<L> {
  private readonly counts = new Map<string, number>();

  constructor(name: string, help: string, labelNames: readonly L[] = []) {
    super(name, help, labelNames, "counter");
  }

  inc(labels: Labels<L>, by = 1): void {
    if (!(by >= 0) || !Number.isFinite(by)) return;
    const { key, values } = this.key(labels);
    if (!this.series.has(key)) this.series.set(key, { values });
    this.counts.set(key, (this.counts.get(key) ?? 0) + by);
  }

  value(labels: Labels<L>): number {
    return this.counts.get(this.key(labels).key) ?? 0;
  }

  render(): string {
    let out = this.header();
    for (const [key, { values }] of this.series) out += `${this.name}${labelText(this.labelNames, values)} ${formatValue(this.counts.get(key) ?? 0)}\n`;
    return out;
  }
}

export class Gauge<L extends string = never> extends Family<L> {
  private readonly values = new Map<string, number>();
  /** When set, the gauge's samples are computed at scrape time instead of from `set`. */
  collect: (() => Iterable<readonly [Labels<L>, number]>) | null = null;

  constructor(name: string, help: string, labelNames: readonly L[] = []) {
    super(name, help, labelNames, "gauge");
  }

  set(labels: Labels<L>, value: number): void {
    const { key, values } = this.key(labels);
    if (!this.series.has(key)) this.series.set(key, { values });
    this.values.set(key, value);
  }

  value(labels: Labels<L>): number | undefined {
    return this.values.get(this.key(labels).key);
  }

  render(): string {
    let out = this.header();
    if (this.collect !== null) {
      for (const [labels, value] of this.collect()) out += `${this.name}${labelText(this.labelNames, this.key(labels).values)} ${formatValue(value)}\n`;
      return out;
    }
    for (const [key, { values }] of this.series) out += `${this.name}${labelText(this.labelNames, values)} ${formatValue(this.values.get(key) ?? 0)}\n`;
    return out;
  }
}

export class Histogram<L extends string = never> extends Family<L> {
  private readonly data = new Map<string, { buckets: number[]; sum: number; count: number }>();

  constructor(
    name: string,
    help: string,
    labelNames: readonly L[],
    private readonly bounds: readonly number[],
  ) {
    super(name, help, labelNames, "histogram");
  }

  observe(labels: Labels<L>, value: number): void {
    if (!Number.isFinite(value)) return;
    const { key, values } = this.key(labels);
    if (!this.series.has(key)) this.series.set(key, { values });
    const entry = this.data.get(key) ?? { buckets: this.bounds.map(() => 0), sum: 0, count: 0 };
    this.bounds.forEach((bound, i) => {
      if (value <= bound) entry.buckets[i] = (entry.buckets[i] ?? 0) + 1;
    });
    entry.sum += value;
    entry.count += 1;
    this.data.set(key, entry);
  }

  count(labels: Labels<L>): number {
    return this.data.get(this.key(labels).key)?.count ?? 0;
  }

  render(): string {
    let out = this.header();
    for (const [key, { values }] of this.series) {
      const entry = this.data.get(key);
      if (entry === undefined) continue;
      this.bounds.forEach((bound, i) => {
        out += `${this.name}_bucket${labelText(this.labelNames, values, `le="${formatValue(bound)}"`)} ${String(entry.buckets[i] ?? 0)}\n`;
      });
      out += `${this.name}_bucket${labelText(this.labelNames, values, 'le="+Inf"')} ${String(entry.count)}\n`;
      out += `${this.name}_sum${labelText(this.labelNames, values)} ${formatValue(entry.sum)}\n`;
      out += `${this.name}_count${labelText(this.labelNames, values)} ${String(entry.count)}\n`;
    }
    return out;
  }
}

export class Registry {
  private readonly metrics: Metric[] = [];

  register<M extends Metric>(metric: M): M {
    this.metrics.push(metric);
    return metric;
  }

  /** The whole registry in the Prometheus text format. */
  render(): string {
    return this.metrics.map((metric) => metric.render()).join("");
  }
}

export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
