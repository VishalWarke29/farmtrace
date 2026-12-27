/** One host as its own process: `tsx src/worker-process.ts host-1 6`. */
import { trace } from "@opentelemetry/api";
import { connect } from "./db.ts";
import { Licenses, work } from "./farm.ts";
import { tracerFor } from "./tracing.ts";

const [host = "host-1", count = "4"] = process.argv.slice(2);
const db = connect(Number(count) + 1);
const stop = new AbortController();
const tracer = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  ? tracerFor(host).tracer : trace.getTracer("none");
const licenses = new Licenses(Number(count));

process.on("SIGTERM", () => stop.abort());
await Promise.all(Array.from({ length: Number(count) }, (_, i) =>
  work({ db, tracer, host, name: `${host}/${process.pid}/${i}`, licenses, leaseMs: 1500, stop: stop.signal })));
await db.end();
