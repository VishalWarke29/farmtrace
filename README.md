# FarmTrace: Why Is the Simulation Farm Slow?

![tests](https://github.com/VishalWarke29/farmtrace/actions/workflows/tests.yml/badge.svg)

Chip teams run thousands of simulation jobs on a shared farm. When jobs get slow, everyone sees a long queue and nobody sees why. FarmTrace follows every job with OpenTelemetry, from submit to upload, compares a batch with a normal one, and says in one sentence what is wrong and where.

Stack: TypeScript, Node.js, Fastify, React, PostgreSQL, OpenTelemetry, Vitest

## The idea

In all 80 test cases the longest part of a job was the time in the queue. In 70 of them the queue was only a symptom: something else was slow, so jobs piled up. So FarmTrace names the queue only when every stage of the work runs at its normal speed.

It also checks each host, tool version and test on its own. One slow host in four disappears in the average.

## How it works

- **Queue:** a PostgreSQL table with `FOR UPDATE SKIP LOCKED`. A worker holds a job with a lease and renews it. If the worker dies, the lease ends and another one takes the job. Only the holder of the latest attempt can write the result, so a result is recorded once.
- **Traces:** the trace id is made at submit and stored in the job row, so the queue, the worker and every stage end up in one trace. Spans leave through the standard OTLP exporter and can also go to a collector or Grafana Tempo.
- **Diagnosis:** compares each stage with a normal batch, then finds the host, tool or test that holds most of the extra time.
- **Page:** the finding, a table of hosts and stages with the slow cell marked, and the timeline of any slow job.

## Measured results

From `npm run measure`, saved in `out/results.json`.

| What | Result |
|---|---|
| Planted problems named right (stage and place) | 80 of 80, ten each of eight kinds |
| False alarms on healthy batches | 0 of 20 |
| Jobs finished while 26 worker processes were killed | 10,000 of 10,000, each recorded once |
| Jobs that ran again after a kill | 152 |

The eight kinds: slow storage on one host, slow simulation on one host, slow compile in one tool version, one slower test, slow storage everywhere, too few licenses, upload errors on one host, too many jobs.

## Limits

- The farm is simulated. The queue, the leases, the license waits and the traces are real; the stages themselves are timed waits.
- Planted slowdowns are 1.8 times or more, one at a time. Smaller ones and two at once were not measured.
- It needs a normal batch to compare with.
- After a kill a job can run twice. Its result is still recorded once.

## Run it

Needs Node 22+ and PostgreSQL.

```
npm ci && npm run build
createdb farmtrace
export DATABASE_URL=postgresql://localhost/farmtrace
npm run dev
```

Open http://localhost:8100. Run a normal batch first, then pick a problem.

Tests: `npm test` (it empties the tables, so give it its own database).
