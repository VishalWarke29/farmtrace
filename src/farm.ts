import { setTimeout as sleep } from "node:timers/promises";
import { ROOT_CONTEXT, trace, type Tracer } from "@opentelemetry/api";
import type { Db } from "./db.ts";
import { claim, finish, giveBack, type Job, renew, submit } from "./queue.ts";
import { contextOf, inSpan, traceparentOf } from "./tracing.ts";

export const TESTS = ["shader", "raster", "blend", "cache", "display"];
export const TOOLS = ["sim-4.1", "sim-4.2"];

/** The normal time of each stage in milliseconds. The work itself is simulated by waiting. */
const NORMAL = { fetch: 5, compile: 10, simulate: 24, upload: 4 };
type Work = keyof typeof NORMAL;

/** What is wrong with the farm. Empty means healthy. */
export interface Faults {
  /** A stage takes this many times longer, on one host, for one tool, for one test, or everywhere. */
  slow?: { stage: Work; times: number; host?: string; tool?: string; test?: string }[];
  /** Licenses that other teams hold. */
  licensesTaken?: number;
  /** Chance that an upload from this host fails and the job runs again. */
  uploadErrors?: { host: string; chance: number };
}

/** A pool of simulator licenses. Workers really wait here when it is empty. */
export class Licenses {
  private waiting: (() => void)[] = [];
  constructor(public free: number) {}
  async take() {
    if (this.free > 0) this.free--;
    else await new Promise<void>((go) => this.waiting.push(go));
  }
  give() {
    const next = this.waiting.shift();
    if (next) next();
    else this.free++;
  }
}

export async function submitBatch(db: Db, tracer: Tracer, batch: string, count: number, random = Math.random) {
  const jobs = Array.from({ length: count }, () => {
    const test = TESTS[Math.floor(random() * TESTS.length)]!;
    const tool = TOOLS[Math.floor(random() * TOOLS.length)]!;
    const span = tracer.startSpan("submit", {
      attributes: { "job.batch": batch, "job.test": test, "job.tool": tool },
    }, ROOT_CONTEXT);
    span.end();
    return { batch, test, tool, traceparent: traceparentOf(trace.setSpan(ROOT_CONTEXT, span)) };
  });
  await submit(db, jobs);
}

export interface WorkerOptions {
  db: Db;
  tracer: Tracer;
  host: string;
  name: string;
  licenses: Licenses;
  faults?: Faults;
  leaseMs?: number;
  random?: () => number;
  stop: AbortSignal;
}

function stageTime(stage: Work, job: Job, host: string, faults: Faults, random: () => number) {
  let time = NORMAL[stage] * (0.7 + 0.6 * random());
  for (const f of faults.slow ?? [])
    if (f.stage === stage && (!f.host || f.host === host) && (!f.tool || f.tool === job.tool)
        && (!f.test || f.test === job.test))
      time *= f.times;
  return time;
}

/** Take jobs until told to stop. Every stage of a job is one span in the trace of that job. */
export async function work(o: WorkerOptions) {
  const { db, tracer, host, name, licenses, faults = {}, leaseMs = 5000, random = Math.random } = o;
  while (!o.stop.aborted) {
    const job = await claim(db, name, leaseMs);
    if (!job) {
      await sleep(5);
      continue;
    }
    const about = { "job.batch": job.batch, "job.test": job.test, "job.tool": job.tool,
                    "job.attempt": job.attempt };
    const parent = contextOf(job.traceparent);
    if (job.attempt === 1)
      tracer.startSpan("queue", { startTime: job.submitted_at, attributes: about }, parent).end();

    const keep = setInterval(() => void renew(db, job, name, leaseMs).catch(() => {}), leaseMs / 3);
    try {
      await inSpan(tracer, "job", parent, about, async (ctx) => {
        const stage = (s: Work) =>
          inSpan(tracer, s, ctx, about, async () => {
            await sleep(stageTime(s, job, host, faults, random));
            if (s === "upload" && faults.uploadErrors?.host === host && random() < faults.uploadErrors.chance)
              throw new Error("upload refused by storage");
          });
        await stage("fetch");
        await stage("compile");
        await inSpan(tracer, "license", ctx, about, () => licenses.take());
        try {
          await stage("simulate");
        } finally {
          licenses.give();
        }
        await stage("upload");
      });
      await finish(db, job, name);
    } catch {
      await giveBack(db, job, name, 10);
    } finally {
      clearInterval(keep);
    }
  }
}

export const HOSTS = ["host-1", "host-2", "host-3", "host-4"];
