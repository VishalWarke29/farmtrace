import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { connect, prepare } from "../src/db.ts";
import { claim, finish, giveBack, renew, submit } from "../src/queue.ts";

const db = connect(20);
const jobs = (n: number) => Array.from({ length: n }, () => ({ batch: "b", test: "t", tool: "x", traceparent: "" }));
const count = async (sql: string) => (await db.query(sql)).rows[0].n as number;

beforeAll(() => prepare(db));
beforeEach(() => db.query("truncate job, result, span cascade"));
afterAll(() => db.end());

test("many workers asking at once never get the same job", async () => {
  await submit(db, jobs(200));
  const got = await Promise.all(Array.from({ length: 200 }, (_, i) => claim(db, `w${i}`, 5000)));
  expect(new Set(got.map((j) => j!.id)).size).toBe(200);
});

test("jobs come out in the order they were submitted", async () => {
  await submit(db, jobs(3));
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await claim(db, "w", 5000))!.id);
  expect(ids).toEqual([...ids].sort((a, b) => a - b));
});

test("a job whose worker died goes to another worker, and only one result is kept", async () => {
  await submit(db, jobs(1));
  const first = (await claim(db, "dead", 30))!;
  expect(await claim(db, "other", 30)).toBeUndefined();
  await sleep(60);
  const second = (await claim(db, "other", 5000))!;
  expect(second).toMatchObject({ id: first.id, attempt: 2 });
  expect(await finish(db, first, "dead")).toBe(false);
  expect(await finish(db, second, "other")).toBe(true);
  expect(await finish(db, second, "other")).toBe(false);
  expect(await count("select count(*) as n from result")).toBe(1);
});

test("a worker that renews keeps its job, and one that lost it is told", async () => {
  await submit(db, jobs(1));
  const job = (await claim(db, "w", 80))!;
  await sleep(50);
  expect(await renew(db, job, "w", 200)).toBe(true);
  await sleep(60);
  expect(await claim(db, "other", 100)).toBeUndefined();
  await sleep(200);
  await claim(db, "other", 5000);
  expect(await renew(db, job, "w", 200)).toBe(false);
});

test("a job that keeps failing stops after its last attempt", async () => {
  await submit(db, jobs(1));
  for (let i = 0; i < 3; i++) await giveBack(db, (await claim(db, "w", 5000))!, "w");
  expect(await claim(db, "w", 5000)).toBeUndefined();
  expect(await count("select count(*) as n from job where state = 'failed'")).toBe(1);
});
