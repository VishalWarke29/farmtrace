import pg from "pg";

pg.types.setTypeParser(20, Number); // bigint counts fit in a number here

export const connect = (max = 16) =>
  new pg.Pool({
    connectionString: process.env.DATABASE_URL ?? "postgresql://postgres@localhost:5433/farmtrace",
    max,
  });

export type Db = pg.Pool;

const SCHEMA = `
create table if not exists job (
    id           bigint generated always as identity primary key,
    batch        text not null,
    test         text not null,
    tool         text not null,
    traceparent  text not null,
    state        text not null default 'waiting' check (state in ('waiting', 'running', 'done', 'failed')),
    attempt      int not null default 0,
    worker       text,
    lease_until  timestamptz,
    submitted_at timestamptz not null default clock_timestamp(),
    finished_at  timestamptz
);
create index if not exists job_open on job (id) where state in ('waiting', 'running');
create index if not exists job_batch on job (batch, state);

create table if not exists result (
    job_id  bigint primary key references job on delete cascade,
    attempt int not null,
    worker  text not null
);

create table if not exists span (
    trace_id  text not null,
    span_id   text not null,
    parent_id text,
    name      text not null,
    start_us  bigint not null,
    dur_us    int not null,
    batch     text,
    host      text,
    test      text,
    tool      text,
    attempt   int,
    error     text,
    primary key (trace_id, span_id)
);
create index if not exists span_batch on span (batch, name);
`;

export async function prepare(db: Db) {
  await db.query(SCHEMA);
}
