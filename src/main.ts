import { fileURLToPath } from "node:url";
import { connect, prepare } from "./db.ts";
import { HOSTS, Licenses, submitBatch, work } from "./farm.ts";
import { build, type Problem } from "./server.ts";
import { tracerFor } from "./tracing.ts";

const PROBLEMS: Problem[] = [
  { id: "normal", label: "Normal batch", faults: {}, jobs: 240 },
  { id: "slow-disk", label: "Slow storage on host-3", jobs: 240,
    faults: { slow: [{ stage: "fetch", times: 4, host: "host-3" }] } },
  { id: "new-tool", label: "Slow compile in sim-4.2", jobs: 240,
    faults: { slow: [{ stage: "compile", times: 3, tool: "sim-4.2" }] } },
  { id: "licenses", label: "Too few licenses", jobs: 240, faults: { licensesTaken: 7 } },
  { id: "upload", label: "Upload errors on host-2", jobs: 240,
    faults: { uploadErrors: { host: "host-2", chance: 0.35 } } },
  { id: "flood", label: "Too many jobs", jobs: 900, faults: {} },
];

const port = Number(process.env.PORT ?? 8100);
const db = connect(30);
await prepare(db);
process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??= `http://localhost:${port}/v1/traces`;
const tracers = HOSTS.map((host) => tracerFor(host));

/** One batch at a time: a second one waits for the first. */
let last = Promise.resolve();

async function run(batch: string, problem: Problem) {
  const stop = new AbortController();
  const licenses = new Licenses(10 - (problem.faults.licensesTaken ?? 0));
  await submitBatch(db, tracers[0]!.tracer, batch, problem.jobs);
  const workers = Array.from({ length: 12 }, (_, i) => work({
    db, tracer: tracers[i % 4]!.tracer, host: HOSTS[i % 4]!, name: `${HOSTS[i % 4]}/${i}`,
    licenses, faults: problem.faults, stop: stop.signal }));
  for (let open = 1; open > 0;) {
    await new Promise((go) => setTimeout(go, 100));
    const { rows } = await db.query(
      "select count(*) as open from job where batch = $1 and state in ('waiting', 'running')", [batch]);
    open = rows[0].open;
  }
  stop.abort();
  await Promise.all(workers);
}

const app = build({
  db, problems: PROBLEMS, page: fileURLToPath(new URL("../dist", import.meta.url)),
  start: async (batch, problem) => {
    last = last.then(() => run(batch, problem)).catch((e) => console.error(e));
  },
});
await app.listen({ port, host: "127.0.0.1" });
console.log(`FarmTrace is at http://localhost:${port}`);
