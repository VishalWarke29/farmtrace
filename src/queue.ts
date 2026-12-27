import type { Db } from "./db.ts";

export interface Job {
  id: number;
  batch: string;
  test: string;
  tool: string;
  traceparent: string;
  attempt: number;
  submitted_at: Date;
}

export interface NewJob {
  batch: string;
  test: string;
  tool: string;
  traceparent: string;
}

export async function submit(db: Db, jobs: NewJob[]) {
  await db.query(
    `insert into job (batch, test, tool, traceparent)
     select * from unnest($1::text[], $2::text[], $3::text[], $4::text[])`,
    [jobs.map((j) => j.batch), jobs.map((j) => j.test), jobs.map((j) => j.tool),
     jobs.map((j) => j.traceparent)],
  );
}

/**
 * Take the oldest open job. SKIP LOCKED lets many workers ask at once without
 * waiting for each other. A running job whose lease ran out counts as open: its
 * worker died or lost its connection.
 */
export async function claim(db: Db, worker: string, leaseMs: number): Promise<Job | undefined> {
  const { rows } = await db.query<Job>(
    `update job set state = 'running', worker = $1, attempt = attempt + 1,
                    lease_until = clock_timestamp() + $2 * interval '1 millisecond'
     where id = (select id from job
                 where state = 'waiting' or (state = 'running' and lease_until < clock_timestamp())
                 order by id for update skip locked limit 1)
     returning id, batch, test, tool, traceparent, attempt, submitted_at`,
    [worker, leaseMs],
  );
  return rows[0];
}

/** Keep a long job. False means another worker has it now. */
export async function renew(db: Db, job: Job, worker: string, leaseMs: number) {
  const { rowCount } = await db.query(
    `update job set lease_until = clock_timestamp() + $4 * interval '1 millisecond'
     where id = $1 and attempt = $2 and worker = $3 and state = 'running'`,
    [job.id, job.attempt, worker, leaseMs],
  );
  return rowCount === 1;
}

/** Record the result once. A worker that lost its lease changes nothing and gets false. */
export async function finish(db: Db, job: Job, worker: string) {
  const { rowCount } = await db.query(
    `with mine as (
         update job set state = 'done', finished_at = clock_timestamp()
         where id = $1 and attempt = $2 and worker = $3 and state = 'running' returning id)
     insert into result (job_id, attempt, worker) select id, $2, $3 from mine`,
    [job.id, job.attempt, worker],
  );
  return rowCount === 1;
}

/** Give a job back after an error, or give up after three attempts. */
export async function giveBack(db: Db, job: Job, worker: string, maxAttempts = 3) {
  await db.query(
    `update job set state = case when attempt >= $4 then 'failed' else 'waiting' end
     where id = $1 and attempt = $2 and worker = $3 and state = 'running'`,
    [job.id, job.attempt, worker, maxAttempts],
  );
}
