import { type Context, context, propagation, ROOT_CONTEXT, trace, type Tracer } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor, NodeTracerProvider, type SpanExporter,
} from "@opentelemetry/sdk-trace-node";

propagation.setGlobalPropagator(new W3CTraceContextPropagator());

/**
 * One tracer per host. Spans leave through the standard OTLP exporter, so they
 * can go to this server, to a collector, or to Grafana Tempo without a change.
 */
export function tracerFor(host: string, exporter?: SpanExporter) {
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": "farm-worker", "host.name": host }),
    spanProcessors: [
      new BatchSpanProcessor(
        exporter ?? new OTLPTraceExporter({
          url: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "http://localhost:8100/v1/traces",
        }),
        { maxQueueSize: 20_000, scheduledDelayMillis: 200 },
      ),
    ],
  });
  return { tracer: provider.getTracer("farmtrace"), flush: () => provider.forceFlush(),
           close: () => provider.shutdown() };
}

/** The trace of a job starts when it is submitted, so its id travels in the job row. */
export function traceparentOf(ctx: Context) {
  const carrier: Record<string, string> = {};
  propagation.inject(ctx, carrier);
  return carrier.traceparent ?? "";
}

export const contextOf = (traceparent: string) =>
  propagation.extract(ROOT_CONTEXT, { traceparent });

export async function inSpan<T>(
  tracer: Tracer, name: string, parent: Context, attributes: Record<string, string | number>,
  work: (ctx: Context) => Promise<T>,
): Promise<T> {
  const span = tracer.startSpan(name, { attributes }, parent);
  const ctx = trace.setSpan(parent, span);
  try {
    return await context.with(ctx, () => work(ctx));
  } catch (error) {
    span.setAttribute("error.message", (error as Error).message);
    throw error;
  } finally {
    span.end();
  }
}
