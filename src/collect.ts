import type { Db } from "./db.ts";

interface Value { stringValue?: string; intValue?: number | string; doubleValue?: number }
interface KeyValue { key: string; value: Value }
interface OtlpSpan {
  traceId: string; spanId: string; parentSpanId?: string; name: string;
  startTimeUnixNano: string; endTimeUnixNano: string; attributes?: KeyValue[];
}
export interface OtlpTraces {
  resourceSpans?: {
    resource?: { attributes?: KeyValue[] };
    scopeSpans?: { spans?: OtlpSpan[] }[];
  }[];
}

const table = (list: KeyValue[] = []) =>
  new Map(list.map(({ key, value }) =>
    [key, String(value.stringValue ?? value.intValue ?? value.doubleValue ?? "")]));

/** Store an OTLP/JSON message. A message that is sent twice is stored once. */
export async function store(db: Db, message: OtlpTraces) {
  const rows: Record<string, unknown>[] = [];
  for (const { resource, scopeSpans = [] } of message.resourceSpans ?? []) {
    const host = table(resource?.attributes).get("host.name");
    for (const span of scopeSpans.flatMap((s) => s.spans ?? [])) {
      const at = table(span.attributes);
      const start = BigInt(span.startTimeUnixNano);
      rows.push({
        trace_id: span.traceId, span_id: span.spanId, parent_id: span.parentSpanId || null,
        name: span.name, start_us: Number(start / 1000n),
        dur_us: Number((BigInt(span.endTimeUnixNano) - start) / 1000n),
        batch: at.get("job.batch"), host, test: at.get("job.test"), tool: at.get("job.tool"),
        attempt: at.has("job.attempt") ? Number(at.get("job.attempt")) : null,
        error: at.get("error.message") ?? null,
      });
    }
  }
  if (rows.length)
    await db.query(
      `insert into span select * from jsonb_populate_recordset(null::span, $1::jsonb)
       on conflict do nothing`, [JSON.stringify(rows)]);
  return rows.length;
}
