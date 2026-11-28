import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface SpanStatus {
  code: 'UNSET' | 'OK' | 'ERROR';
  message?: string;
}

export interface SharkSpanData {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 'INTERNAL' | 'CLIENT' | 'PRODUCER' | 'CONSUMER';
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  durationMs: number;
  attributes: Record<string, string | number | boolean>;
  status: SpanStatus;
}

export interface TurnUsageMetrics {
  traceId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  llmCalls: number;
  toolCalls: number;
  durationMs: number;
}

export interface SpanExporter {
  exportSpans(spans: SharkSpanData[]): Promise<void> | void;
}

/**
 * Exports OpenTelemetry-compatible spans to a local JSONL file (`.shark/traces.jsonl`).
 */
export class JsonlTraceExporter implements SpanExporter {
  private filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath
      ? path.resolve(filePath)
      : path.resolve(process.cwd(), '.shark', 'traces.jsonl');
  }

  public exportSpans(spans: SharkSpanData[]): void {
    if (spans.length === 0) return;
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const lines = spans.map(s => JSON.stringify(s)).join('\n') + '\n';
      fs.appendFileSync(this.filePath, lines, 'utf-8');
    } catch {}
  }
}

export interface OtlpHttpSpanExporterOptions {
  endpoint?: string;
  serviceName?: string;
  headers?: Record<string, string>;
}

/**
 * Exports spans over HTTP in standard OTLP/JSON format (compatible with Arize Phoenix, Langfuse, Jaeger, Datadog).
 */
export class OtlpHttpSpanExporter implements SpanExporter {
  private endpoint: string;
  private serviceName: string;
  private headers: Record<string, string>;

  constructor(options: OtlpHttpSpanExporterOptions = {}) {
    this.endpoint =
      options.endpoint ||
      process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
      'http://localhost:4318/v1/traces';
    this.serviceName = options.serviceName || process.env.OTEL_SERVICE_NAME || 'shark-ai-sdk';
    this.headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
  }

  public async exportSpans(spans: SharkSpanData[]): Promise<void> {
    if (spans.length === 0) return;
    const otlpPayload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: this.serviceName } }
            ]
          },
          scopeSpans: [
            {
              scope: { name: 'shark-sdk', version: '0.1.0' },
              spans: spans.map(s => ({
                traceId: s.traceId,
                spanId: s.spanId,
                parentSpanId: s.parentSpanId,
                name: s.name,
                kind: s.kind === 'CLIENT' ? 3 : 1,
                startTimeUnixNano: s.startTimeUnixNano,
                endTimeUnixNano: s.endTimeUnixNano,
                attributes: Object.entries(s.attributes).map(([k, v]) => ({
                  key: k,
                  value:
                    typeof v === 'number'
                      ? Number.isInteger(v)
                        ? { intValue: String(v) }
                        : { doubleValue: v }
                      : typeof v === 'boolean'
                        ? { boolValue: v }
                        : { stringValue: String(v) }
                })),
                status: {
                  code: s.status.code === 'OK' ? 1 : s.status.code === 'ERROR' ? 2 : 0,
                  message: s.status.message || ''
                }
              }))
            }
          ]
        }
      ]
    };

    try {
      await fetch(this.endpoint, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify(otlpPayload)
      });
    } catch {}
  }
}

export class ActiveSpan {
  public readonly traceId: string;
  public readonly spanId: string;
  public readonly parentSpanId?: string;
  public readonly name: string;
  public readonly kind: SharkSpanData['kind'];
  private readonly startMs: number;
  private readonly startNano: bigint;
  private attributes: Record<string, string | number | boolean>;
  private status: SpanStatus = { code: 'UNSET' };
  private ended = false;

  constructor(
    private readonly tracer: SharkTracer,
    params: {
      traceId: string;
      parentSpanId?: string;
      name: string;
      kind?: SharkSpanData['kind'];
      attributes?: Record<string, string | number | boolean>;
    }
  ) {
    this.traceId = params.traceId;
    this.spanId = randomBytes(8).toString('hex');
    this.parentSpanId = params.parentSpanId;
    this.name = params.name;
    this.kind = params.kind || 'INTERNAL';
    this.startMs = Date.now();
    this.startNano = BigInt(this.startMs) * 1_000_000n;
    this.attributes = { ...(params.attributes || {}) };
  }

  public setAttribute(key: string, value: string | number | boolean): this {
    this.attributes[key] = value;
    return this;
  }

  public setAttributes(attrs: Record<string, string | number | boolean>): this {
    Object.assign(this.attributes, attrs);
    return this;
  }

  public setStatus(code: SpanStatus['code'], message?: string): this {
    this.status = { code, message };
    return this;
  }

  public end(statusCode?: SpanStatus['code'], message?: string): SharkSpanData {
    if (statusCode) {
      this.status = { code: statusCode, message: message ?? this.status.message };
    } else if (this.status.code === 'UNSET') {
      this.status = { code: 'OK' };
    }

    const endMs = Date.now();
    const durationMs = Math.max(0, endMs - this.startMs);
    const endNano = this.startNano + BigInt(durationMs) * 1_000_000n;

    const data: SharkSpanData = {
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: this.startNano.toString(),
      endTimeUnixNano: endNano.toString(),
      durationMs,
      attributes: this.attributes,
      status: this.status
    };

    if (!this.ended) {
      this.ended = true;
      this.tracer.recordSpan(data);
    }

    return data;
  }
}

export interface SharkTracerOptions {
  exporters?: SpanExporter[];
}

export class SharkTracer {
  private exporters: SpanExporter[];
  private recordedSpans: SharkSpanData[] = [];

  constructor(options: SharkTracerOptions = {}) {
    this.exporters = options.exporters || [];
  }

  public addExporter(exporter: SpanExporter): void {
    this.exporters.push(exporter);
  }

  public createTraceId(): string {
    return randomBytes(16).toString('hex');
  }

  public startSpan(params: {
    traceId?: string;
    parentSpanId?: string;
    name: string;
    kind?: SharkSpanData['kind'];
    attributes?: Record<string, string | number | boolean>;
  }): ActiveSpan {
    return new ActiveSpan(this, {
      traceId: params.traceId || this.createTraceId(),
      parentSpanId: params.parentSpanId,
      name: params.name,
      kind: params.kind,
      attributes: params.attributes
    });
  }

  public recordSpan(span: SharkSpanData): void {
    this.recordedSpans.push(span);
    for (const exporter of this.exporters) {
      try {
        void Promise.resolve(exporter.exportSpans([span])).catch(() => {});
      } catch {}
    }
  }

  public getRecordedSpans(traceId?: string): SharkSpanData[] {
    if (!traceId) return [...this.recordedSpans];
    return this.recordedSpans.filter(s => s.traceId === traceId);
  }

  public clearRecordedSpans(): void {
    this.recordedSpans = [];
  }

  /**
   * Reads recorded spans from `.shark/traces.jsonl` on disk.
   */
  public static readFromJsonl(
    filePath?: string,
    filter?: { traceId?: string; sessionId?: string; limit?: number }
  ): SharkSpanData[] {
    const resolved = filePath
      ? path.resolve(filePath)
      : path.resolve(process.cwd(), '.shark', 'traces.jsonl');
    if (!fs.existsSync(resolved)) {
      return [];
    }
    try {
      const lines = fs
        .readFileSync(resolved, 'utf-8')
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean);
      let spans: SharkSpanData[] = [];
      for (const line of lines) {
        try {
          spans.push(JSON.parse(line));
        } catch {}
      }
      if (filter?.traceId) {
        spans = spans.filter(s => s.traceId === filter.traceId);
      }
      if (filter?.sessionId) {
        const matchingTraceIds = new Set(
          spans
            .filter(s => s.attributes?.['session.id'] === filter.sessionId)
            .map(s => s.traceId)
        );
        spans = spans.filter(
          s => matchingTraceIds.has(s.traceId) || s.attributes?.['session.id'] === filter.sessionId
        );
      }
      if (filter?.limit && filter.limit > 0) {
        spans = spans.slice(-filter.limit);
      }
      return spans;
    } catch {
      return [];
    }
  }

  /**
   * Formats a list of spans into a human-readable ASCII tree with latency and token usage.
   */
  public static formatTraceTree(spans: SharkSpanData[]): string {
    if (spans.length === 0) {
      return 'Nenhum span de telemetria encontrado.';
    }
    const byTrace = new Map<string, SharkSpanData[]>();
    for (const s of spans) {
      const list = byTrace.get(s.traceId) || [];
      list.push(s);
      byTrace.set(s.traceId, list);
    }

    const lines: string[] = [];
    for (const [traceId, traceSpans] of byTrace.entries()) {
      const root = traceSpans.find(s => !s.parentSpanId) || traceSpans[0];
      const children = traceSpans.filter(s => s !== root);
      const statusIcon = root.status.code === 'ERROR' ? '❌' : '✅';
      const tokensInfo =
        root.attributes['gen_ai.usage.total_tokens'] !== undefined
          ? ` | ${root.attributes['gen_ai.usage.total_tokens']} tokens (in: ${root.attributes['gen_ai.usage.input_tokens'] ?? 0}, out: ${root.attributes['gen_ai.usage.output_tokens'] ?? 0})`
          : '';
      lines.push(
        `${statusIcon} Trace [${traceId.slice(0, 12)}...] ${root.name} (${root.durationMs}ms${tokensInfo})`
      );
      children.forEach((child, idx) => {
        const branch = idx === children.length - 1 ? '└──' : '├──';
        const childIcon = child.status.code === 'ERROR' ? '❌' : '•';
        const childMeta: string[] = [`${child.durationMs}ms`];
        if (child.attributes['gen_ai.usage.input_tokens'] !== undefined) {
          childMeta.push(
            `in:${child.attributes['gen_ai.usage.input_tokens']} out:${child.attributes['gen_ai.usage.output_tokens'] ?? 0}`
          );
        }
        lines.push(`   ${branch} ${childIcon} ${child.name} (${childMeta.join(', ')})`);
      });
    }
    return lines.join('\n');
  }
}

