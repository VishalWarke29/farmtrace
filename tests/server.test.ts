import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { connect, prepare } from "../src/db.ts";
import { DbExporter } from "../src/exporter.ts";
import { Licenses, submitBatch, work } from "../src/farm.ts";
import { build } from "../src/server.ts";
import { tracerFor } from "../src/tracing.ts";

const db = connect(10);
const started: string[] = [];
const app = build({ db, problems: [{ id: "normal", label: "Normal", faults: {}, jobs: 1 }],
                    start: async (batch) => { started.push(batch); } });

beforeAll(() => prepare(db));
beforeEach(() => db.query("truncate job, result, span cascade"));
afterAll(async () => { await app.close(); await db.end(); });

async function runJobs(batch: string, count: number) {
  const { tracer, flush } = tracerFor("host-1", new DbExporter(db));
  const stop = new AbortController();
  await submitBatch(db, tracer, batch, count);
  const workers = [0, 1].map((i) => work({ db, tracer, host: "host-1", name: `w${i}`,
                                           licenses: new Licenses(1), stop: stop.signal }));
  for (let open = 1; open;)
    open = (await db.query("select count(*) as n from job where state <> 'done'")).rows[0].n;
  stop.abort();
  await Promise.all(workers);
  await flush();
}

test("every step of a job is in one trace, from submit to upload", async () => {
  await runJobs("normal-a", 3);
  const { slowest } = (await app.inject("/api/batches/normal-a")).json();
  expect(slowest).toHaveLength(3);
  const spans = (await app.inject(`/api/traces/${slowest[0].trace_id}`)).json();
  expect(spans.map((s: { name: string }) => s.name).sort()).toEqual(
    ["compile", "fetch", "job", "license", "queue", "simulate", "submit", "upload"]);
  const id = (name: string) => spans.find((s: { name: string }) => s.name === name);
  expect(id("job").parent_id).toBe(id("submit").span_id);
  expect(id("fetch").parent_id).toBe(id("job").span_id);
});

test("a message with spans that comes twice is stored once", async () => {
  const message = { resourceSpans: [{
    resource: { attributes: [{ key: "host.name", value: { stringValue: "host-9" } }] },
    scopeSpans: [{ spans: [{ traceId: "a".repeat(32), spanId: "b".repeat(16), name: "fetch",
      startTimeUnixNano: "1798358679499000000", endTimeUnixNano: "1798358679504500000",
      attributes: [{ key: "job.batch", value: { stringValue: "x" } }] }] }] }] };
  for (let i = 0; i < 2; i++)
    expect((await app.inject({ method: "POST", url: "/v1/traces", payload: message })).statusCode).toBe(200);
  const { rows } = await db.query("select host, dur_us, batch from span");
  expect(rows).toEqual([{ host: "host-9", dur_us: 5500, batch: "x" }]);
});

test("starting a batch checks the name of the problem", async () => {
  const post = (problem: string) => app.inject({ method: "POST", url: "/api/batches", payload: { problem } });
  expect((await post("nothing")).statusCode).toBe(400);
  expect((await post("normal")).statusCode).toBe(201);
  expect(started).toHaveLength(1);
});

test("an unknown batch or trace gives 404", async () => {
  expect((await app.inject("/api/batches/none")).statusCode).toBe(404);
  expect((await app.inject("/api/traces/none")).statusCode).toBe(404);
});
