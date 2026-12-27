import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { type OtlpTraces, store } from "./collect.ts";
import type { Db } from "./db.ts";
import { diagnose, rowsOf, STAGES } from "./diagnose.ts";
import type { Faults } from "./farm.ts";

export interface Problem {
  id: string;
  label: string;
  faults: Faults;
  jobs: number;
}

export interface Options {
  db: Db;
  problems: Problem[];
  /** Runs a batch on the farm. The server only starts it. */
  start: (batch: string, problem: Problem) => Promise<void>;
  page?: string;
}

export function build({ db, problems, start, page }: Options) {
  const app = Fastify({ bodyLimit: 20 * 1024 * 1024 });

  /** The normal batch to compare with: the last finished one marked as normal. */
  async function normalFor(batch: string) {
    const { rows } = await db.query(
      `select batch from job where batch like 'normal-%' and batch <> $1
       group by batch having bool_and(state in ('done', 'failed')) order by min(id) desc limit 1`, [batch]);
    return rows[0]?.batch as string | undefined;
  }

  // Any OpenTelemetry SDK or collector can send here with OTLP over HTTP as JSON.
  app.post<{ Body: OtlpTraces }>("/v1/traces", async (request) => {
    await store(db, request.body);
    return {};
  });

  app.get("/api/problems", async () => problems.map(({ id, label }) => ({ id, label })));

  app.get("/api/batches", async () => {
    const { rows } = await db.query(
      `select batch, count(*) as jobs, count(*) filter (where state = 'done') as done,
              count(*) filter (where attempt > 1) as ran_again, min(submitted_at) as started_at,
              bool_and(state in ('done', 'failed')) as finished
       from job group by batch order by min(id) desc limit 30`);
    return rows;
  });

  app.post<{ Body: { problem: string } }>("/api/batches", {
    schema: { body: { type: "object", required: ["problem"], properties: { problem: { type: "string" } } } },
  }, async (request, reply) => {
    const problem = problems.find((p) => p.id === request.body.problem);
    if (!problem) return reply.code(400).send({ error: "There is no problem with this name." });
    const batch = `${problem.id}-${Date.now().toString(36)}`;
    await start(batch, problem);
    return reply.code(201).send({ batch });
  });

  app.get<{ Params: { batch: string } }>("/api/batches/:batch", async (request, reply) => {
    const { batch } = request.params;
    const now = await rowsOf(db, batch);
    if (!now.length) return reply.code(404).send({ error: "No spans have arrived for this batch yet." });
    const normalBatch = await normalFor(batch);
    const normal = normalBatch ? await rowsOf(db, normalBatch) : [];
    const { rows: cells } = await db.query(
      `select host, name as stage, avg(dur_us) as mean_us, count(*) as jobs,
              count(error) as errors
       from span where batch = $1 and name = any($2) and host is not null group by host, name`,
      [batch, STAGES]);
    const usual = new Map(STAGES.map((stage) => {
      const of = normal.filter((r) => r.name === stage);
      return [stage, of.reduce((a, r) => a + r.dur_us, 0) / Math.max(of.length, 1)];
    }));
    const { rows: slowest } = await db.query(
      `select trace_id, sum(dur_us) as total_us, max(test) as test, max(tool) as tool, max(host) as host
       from span where batch = $1 and name in ('queue', 'job')
       group by trace_id order by sum(dur_us) desc limit 12`, [batch]);
    return {
      batch, compared_with: normalBatch ?? null,
      finding: normal.length ? diagnose(now, normal)
        : { kind: "healthy", text: "There is no normal batch to compare with yet. Run one first." },
      cells: cells.map((c) => ({ ...c, mean_us: Number(c.mean_us), usual_us: usual.get(c.stage) ?? 0 })),
      slowest: slowest.map((s) => ({ ...s, total_us: Number(s.total_us) })),
    };
  });

  app.get<{ Params: { id: string } }>("/api/traces/:id", async (request, reply) => {
    const { rows } = await db.query(
      `select span_id, parent_id, name, start_us, dur_us, host, attempt, error
       from span where trace_id = $1 order by start_us, start_us + dur_us`, [request.params.id]);
    return rows.length ? rows : reply.code(404).send({ error: "There is no trace with this id." });
  });

  if (page && existsSync(page)) app.register(fastifyStatic, { root: page });
  return app;
}
