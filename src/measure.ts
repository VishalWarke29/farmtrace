/** Three measurements: finding planted faults, losing no job when workers die, and the cost of tracing. */
import { fork } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { trace } from "@opentelemetry/api";
import { connect, prepare } from "./db.ts";
import { diagnose, rowsOf, type Row } from "./diagnose.ts";
import { type Faults, HOSTS, Licenses, submitBatch, TESTS, TOOLS, work } from "./farm.ts";
import { DbExporter } from "./exporter.ts";
import { tracerFor } from "./tracing.ts";

const db = connect(40);
await prepare(db);
const WORKERS = 12;
const LICENSES = 10;
const JOBS = 240;

/** Repeatable random numbers. */
export function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const tracers = new Map(HOSTS.map((h) => [h, tracerFor(h, new DbExporter(db))]));

async function drained(batch: string) {
  for (;;) {
    const { rows } = await db.query(
      "select count(*) as open from job where batch = $1 and state in ('waiting', 'running')", [batch]);
    if (rows[0].open === 0) return;
    await sleep(20);
  }
}

export async function runBatch(batch: string, faults: Faults, random: () => number, jobs = JOBS) {
  const stop = new AbortController();
  const licenses = new Licenses(LICENSES - (faults.licensesTaken ?? 0));
  await submitBatch(db, tracers.get(HOSTS[0]!)!.tracer, batch, jobs, random);
  const workers = Array.from({ length: WORKERS }, (_, i) => {
    const host = HOSTS[i % HOSTS.length]!;
    return work({ db, tracer: tracers.get(host)!.tracer, host, name: `${host}/${i}`, licenses, faults,
                  random, stop: stop.signal });
  });
  await drained(batch);
  stop.abort();
  await Promise.all(workers);
  await Promise.all([...tracers.values()].map((t) => t.flush()));
}

async function clear(...batches: string[]) {
  await db.query("delete from job where batch = any($1)", [batches]);
  await db.query("delete from span where batch = any($1)", [batches]);
}

interface Case {
  type: string;
  faults: Faults;
  jobs?: number;
  /** Is this finding the planted fault? */
  right: (f: ReturnType<typeof diagnose>) => boolean;
}

export function makeCase(type: string, random: () => number): Case {
  const pick = <T,>(list: T[]) => list[Math.floor(random() * list.length)]!;
  const times = 1.8 + 3 * random();
  const slow = (stage: "fetch" | "compile" | "simulate" | "upload", where: object,
                dimension?: string, value?: string): Case => ({
    type, faults: { slow: [{ stage, times, ...where }] },
    right: (f) => f.kind === "slow stage" && f.stage === stage && f.where?.dimension === dimension
      && f.where?.value === value,
  });
  const host = pick(HOSTS), tool = pick(TOOLS), test = pick(TESTS);
  switch (type) {
    case "slow storage on one host": return slow("fetch", { host }, "host", host);
    case "slow simulation on one host": return slow("simulate", { host }, "host", host);
    case "slow compile in one tool version": return slow("compile", { tool }, "tool", tool);
    case "one test got slower": return slow("simulate", { test }, "test", test);
    case "slow storage everywhere": return slow("fetch", {});
    case "too few licenses": return {
      type, faults: { licensesTaken: 6 + Math.floor(3 * random()) },
      right: (f) => f.kind === "slow stage" && f.stage === "license" };
    case "upload errors on one host": return {
      type, faults: { uploadErrors: { host, chance: 0.2 + 0.3 * random() } },
      right: (f) => f.kind === "errors" && f.stage === "upload" && f.where?.value === host };
    case "too many jobs": return {
      type, faults: {}, jobs: JOBS * 3, right: (f) => f.kind === "too many jobs" };
    default: return { type: "healthy", faults: {}, right: (f) => f.kind === "healthy" };
  }
}

export const TYPES = [
  "slow storage on one host", "slow simulation on one host", "slow compile in one tool version",
  "one test got slower", "slow storage everywhere", "too few licenses", "upload errors on one host",
  "too many jobs",
];

/** What someone sees who looks only at the slowest part of the average job. */
function longestStage(rows: Row[]) {
  const total = new Map<string, number>();
  for (const r of rows) total.set(r.name, (total.get(r.name) ?? 0) + r.dur_us);
  return [...total].sort((a, b) => b[1] - a[1])[0]![0];
}

async function faultsFound(perType: number, healthy: number, seed: number) {
  const random = seeded(seed);
  const order = [...TYPES.flatMap((t) => Array<string>(perType).fill(t)), ...Array<string>(healthy).fill("healthy")]
    .map((t) => [random(), t] as const).sort((a, b) => a[0] - b[0]).map(([, t]) => t);
  const rows: { type: string; right: boolean; said: string; longest: string; planted: Faults }[] = [];
  const run = `measure-${Date.now()}`;
  await runBatch(`${run}-warm`, {}, random);
  await clear(`${run}-warm`);
  for (const [i, type] of order.entries()) {
    const normal = `${run}-${i}-normal`, now = `${run}-${i}-now`;
    const planted = makeCase(type, random);
    await runBatch(normal, {}, random);
    await runBatch(now, planted.faults, random, planted.jobs);
    const seen = await rowsOf(db, now);
    const finding = diagnose(seen, await rowsOf(db, normal));
    rows.push({ type, right: planted.right(finding), said: finding.text, longest: longestStage(seen),
                planted: planted.faults });
    if (!rows.at(-1)!.right) console.log("MISS", type, JSON.stringify(planted.faults), "->", finding.text);
    await clear(normal, now);
  }
  const faults = rows.filter((r) => r.type !== "healthy");
  const calm = rows.filter((r) => r.type === "healthy");
  return {
    faults: faults.length, faults_named_right: faults.filter((r) => r.right).length,
    healthy_batches: calm.length, false_alarms: calm.filter((r) => !r.right).length,
    longest_part_is_the_queue: faults.filter((r) => r.longest === "queue").length,
    by_type: Object.fromEntries(TYPES.map((t) => {
      const of = rows.filter((r) => r.type === t);
      return [t, `${of.filter((r) => r.right).length} of ${of.length}`];
    })),
    rows,
  };
}

/** Real worker processes, killed at random while they work. */
async function crashes(jobs: number, kills: number) {
  const batch = `crash-${Date.now()}`;
  await submitBatch(db, trace.getTracer("none"), batch, jobs);
  const script = fileURLToPath(new URL("./worker-process.ts", import.meta.url));
  const started: ReturnType<typeof fork>[] = [];
  const start = (i: number) => {
    started[i] = fork(script, [`host-${i + 1}`, "6"], { execArgv: ["--import", "tsx"], stdio: "ignore" });
  };
  for (let i = 0; i < 4; i++) start(i);
  await sleep(1500);
  let killed = 0;
  const finished = async () => (await db.query("select count(*) as n from result r join job j on j.id = r.job_id where batch = $1", [batch])).rows[0].n;
  while (killed < kills && (await finished()) < jobs * 0.9) {
    const i = killed % 4;
    started[i]!.kill("SIGKILL");
    killed++;
    start(i);
    await sleep(700);
  }
  await drained(batch);
  for (const p of started) p.kill("SIGKILL");
  const { rows } = await db.query(
    `select count(*) as jobs, count(r.job_id) as results, count(*) filter (where j.attempt > 1) as ran_again,
            count(*) filter (where j.state <> 'done') as not_done
     from job j left join result r on r.job_id = j.id where j.batch = $1`, [batch]);
  await clear(batch);
  return { ...rows[0], processes_killed: killed };
}

/** Jobs per second with and without spans, in turns, so a slow moment hits both. */
async function cost(rounds: number) {
  const none = trace.getTracer("none");
  const speed = { with: [] as number[], without: [] as number[] };
  for (let i = 0; i < rounds * 2; i++) {
    const traced = i % 2 === 0;
    const batch = `cost-${Date.now()}`;
    const stop = new AbortController();
    const licenses = new Licenses(LICENSES);
    await submitBatch(db, none, batch, 1000);
    const began = performance.now();
    const workers = Array.from({ length: WORKERS }, (_, w) => {
      const host = HOSTS[w % HOSTS.length]!;
      return work({ db, tracer: traced ? tracers.get(host)!.tracer : none, host, name: `${w}`, licenses, stop: stop.signal });
    });
    await drained(batch);
    speed[traced ? "with" : "without"].push(1000 / ((performance.now() - began) / 1000));
    stop.abort();
    await Promise.all(workers);
    await Promise.all([...tracers.values()].map((t) => t.flush()));
    await clear(batch);
  }
  const middle = (l: number[]) => l.sort((a, b) => a - b)[Math.floor(l.length / 2)]!;
  const a = middle(speed.with), b = middle(speed.without);
  return { jobs_per_second_traced: Math.round(a), jobs_per_second_untraced: Math.round(b),
           cost_pct: Number((100 * (1 - a / b)).toFixed(1)) };
}

const [perType = 10, healthy = 20, seed = 2027] = process.argv.slice(2).map(Number);
const result = {
  faults: await faultsFound(perType, healthy, seed),
  crashes: await crashes(perType >= 10 ? 10_000 : 1000, perType >= 10 ? 40 : 5),
  cost: await cost(perType >= 10 ? 7 : 1),
};
mkdirSync("out", { recursive: true });
writeFileSync("out/results.json", JSON.stringify(result, null, 1));
console.log(JSON.stringify({ ...result, faults: { ...result.faults, rows: undefined } }, null, 1));
await db.end();
