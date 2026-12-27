import type { Db } from "./db.ts";

export const STAGES = ["queue", "fetch", "compile", "license", "simulate", "upload"] as const;
export type Stage = (typeof STAGES)[number];
export type Dimension = "host" | "tool" | "test";

export interface Row {
  name: Stage;
  dur_us: number;
  host: string;
  tool: string;
  test: string;
  error: string | null;
}

export interface Finding {
  kind: "healthy" | "slow stage" | "errors" | "too many jobs";
  stage?: Stage;
  where?: { dimension: Dimension; value: string };
  /** How many times slower than on the normal batch. */
  times?: number;
  text: string;
}

const DIMENSIONS: Dimension[] = ["host", "tool", "test"];
const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / Math.max(list.length, 1);

function by<T>(list: T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of list) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

const MIN_JOBS = 20;

function compare(now: Row[], normal: Row[]) {
  const after = mean(now.map((r) => r.dur_us));
  const before = mean(normal.map((r) => r.dur_us));
  return { extra: after - before, times: after / Math.max(before, 1) };
}

/** A slowdown counts when it adds at least 2 ms per job and is a quarter slower. */
const matters = (c: { extra: number; times: number }) => c.extra > 2000 && c.times > 1.25;

/**
 * Compare a batch with a normal one and name what changed.
 *
 * Waiting in the queue is a symptom: it grows whenever anything else is slow. So
 * the queue is named only when no stage of the work itself is slower.
 */
export function diagnose(now: Row[], normal: Row[]): Finding {
  const errors = now.filter((r) => r.error);
  const uploads = now.filter((r) => r.name === "upload").length;
  if (errors.length >= 5 && errors.length > 0.02 * uploads) {
    const [host, list] = [...by(errors, (r) => r.host)].sort((a, b) => b[1].length - a[1].length)[0]!;
    const everywhere = list.length < 0.8 * errors.length;
    const stage = errors[0]!.name;
    return {
      kind: "errors", stage, where: everywhere ? undefined : { dimension: "host", value: host },
      text: `${errors.length} ${stage} errors${everywhere ? "" : `, ${list.length} of them on ${host}`}. `
        + "These jobs ran again.",
    };
  }

  const nowBy = by(now, (r) => r.name);
  const normalBy = by(normal, (r) => r.name);
  const slower = STAGES.map((stage) => {
    const a = nowBy.get(stage) ?? [];
    const b = normalBy.get(stage) ?? [];
    return { stage, a, b, ...compare(a, b) };
  });
  // One slow host in four is lost in the average, so each host, tool and test is checked too.
  const slowPart = ({ a, b }: { a: Row[]; b: Row[] }) => DIMENSIONS.some((dimension) => {
    const usual = by(b, (r) => r[dimension]);
    return [...by(a, (r) => r[dimension])].some(([value, list]) =>
      list.length >= MIN_JOBS && matters(compare(list, usual.get(value) ?? b)));
  });
  const real = slower.filter((s) => s.stage !== "queue" && (matters(s) || slowPart(s)))
    .sort((x, y) => y.extra - x.extra);
  const top = real[0];
  if (!top) {
    const queue = slower[0]!;
    if (queue.times > 1.6 && queue.extra > 20_000)
      return { kind: "too many jobs", stage: "queue", times: queue.times,
               text: `Jobs wait ${queue.times.toFixed(1)} times longer, but every stage runs at its normal speed. `
                 + "More jobs came in than the farm can take." };
    return { kind: "healthy", text: "Nothing is slower than normal." };
  }

  // Which single host, tool or test holds the extra time?
  let where: Finding["where"];
  let times = top.times;
  let bestShare = 0.7;
  for (const dimension of DIMENSIONS) {
    const usual = by(top.b, (r) => r[dimension]);
    const extras = [...by(top.a, (r) => r[dimension])].map(([value, list]) => {
      const before = mean((usual.get(value) ?? top.b).map((r) => r.dur_us));
      const after = mean(list.map((r) => r.dur_us));
      return { value, total: Math.max(after - before, 0) * list.length, times: after / Math.max(before, 1) };
    });
    const sum = extras.reduce((a, e) => a + e.total, 0);
    const most = extras.sort((x, y) => y.total - x.total)[0]!;
    const share = most.total / Math.max(sum, 1);
    // Two tools split any general slowness in half, so a share only counts above that.
    if (top.stage !== "license" && share > bestShare) {
      bestShare = share;
      where = { dimension, value: most.value };
      times = most.times;
    }
  }
  const place = where ? ` on ${where.dimension === "host" ? "" : `${where.dimension} `}${where.value}` : " everywhere";
  return {
    kind: "slow stage", stage: top.stage, where, times,
    text: top.stage === "license"
      ? `Jobs wait ${(top.extra / 1000).toFixed(0)} ms longer for a license. There are too few licenses for the workers.`
      : `${top.stage} is ${times.toFixed(1)} times slower than normal${place}.`,
  };
}

export async function rowsOf(db: Db, batch: string) {
  const { rows } = await db.query<Row>(
    `select name, dur_us, host, tool, test, error from span
     where batch = $1 and name = any($2)`, [batch, STAGES]);
  return rows;
}
