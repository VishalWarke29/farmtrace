import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-node";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { store } from "./collect.ts";
import type { Db } from "./db.ts";

/** Writes spans straight to the database, for runs inside one process. Same OTLP message as over HTTP. */
export class DbExporter implements SpanExporter {
  constructor(private db: Db) {}

  export(spans: ReadableSpan[], done: (result: ExportResult) => void) {
    const bytes = JsonTraceSerializer.serializeRequest(spans);
    store(this.db, JSON.parse(new TextDecoder().decode(bytes))).then(
      () => done({ code: ExportResultCode.SUCCESS }),
      (error: Error) => done({ code: ExportResultCode.FAILED, error }),
    );
  }

  async shutdown() {}
}
