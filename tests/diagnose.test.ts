import { expect, test } from "vitest";
import { diagnose, type Row, STAGES, type Stage } from "../src/diagnose.ts";

const NORMAL: Record<Stage, number> = { queue: 100_000, fetch: 5000, compile: 10_000, license: 10, simulate: 24_000, upload: 4000 };

/** 240 jobs over four hosts, two tools and five tests; `change` alters single rows. */
function batch(change: (r: Row) => Partial<Row> = () => ({})) {
  return Array.from({ length: 240 }, (_, i) => STAGES.map((name): Row => {
    const row: Row = { name, dur_us: NORMAL[name], host: `host-${(i % 4) + 1}`, tool: `sim-${i % 2}`,
                       test: `t${i % 5}`, error: null };
    return { ...row, ...change(row) };
  })).flat();
}

test("a normal batch raises no alarm", () => {
  expect(diagnose(batch(), batch()).kind).toBe("healthy");
});

test("one slow host in four is named although the average hides it", () => {
  const now = batch((r) => (r.name === "fetch" && r.host === "host-3" ? { dur_us: 10_000 } : {}));
  expect(diagnose(now, batch())).toMatchObject({ stage: "fetch", where: { dimension: "host", value: "host-3" } });
});

test("a slow tool version is named, not the hosts it ran on", () => {
  const now = batch((r) => (r.name === "compile" && r.tool === "sim-1" ? { dur_us: 30_000 } : {}));
  expect(diagnose(now, batch())).toMatchObject({ stage: "compile", where: { dimension: "tool", value: "sim-1" } });
});

test("slow storage everywhere has no single place", () => {
  const f = diagnose(batch((r) => (r.name === "fetch" ? { dur_us: 15_000 } : {})), batch());
  expect(f.stage).toBe("fetch");
  expect(f.where).toBeUndefined();
});

test("the queue is not blamed when a stage is slow, however long the queue is", () => {
  const now = batch((r) => (r.name === "queue" ? { dur_us: 900_000 } : r.name === "license" ? { dur_us: 40_000 } : {}));
  expect(diagnose(now, batch()).stage).toBe("license");
});

test("the queue is named when nothing else is slower", () => {
  const now = batch((r) => (r.name === "queue" ? { dur_us: 300_000 } : {}));
  expect(diagnose(now, batch()).kind).toBe("too many jobs");
});

test("errors on one host come before slowness", () => {
  let n = 0;
  const now = batch((r) => (r.name === "upload" && r.host === "host-2" && n++ < 15 ? { error: "refused" } : {}));
  expect(diagnose(now, batch())).toMatchObject({ kind: "errors", stage: "upload", where: { value: "host-2" } });
});
