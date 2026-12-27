import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { type Span, Trace } from "./Trace.tsx";
import "./style.css";

const STAGES = ["queue", "fetch", "compile", "license", "simulate", "upload"];

interface Batch { batch: string; jobs: number; done: number; ran_again: number; finished: boolean }
interface Cell { host: string; stage: string; mean_us: number; usual_us: number; errors: number }
interface Detail {
  batch: string;
  compared_with: string | null;
  finding: { kind: string; stage?: string; text: string; where?: { value: string } };
  cells: Cell[];
  slowest: { trace_id: string; total_us: number; test: string; tool: string }[];
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const reply = await fetch(`/api${path}`, init);
  const body = await reply.json();
  if (!reply.ok) throw new Error(body.error ?? `The server answered ${reply.status}.`);
  return body as T;
}

const ms = (us: number) => `${(us / 1000).toFixed(us < 10_000 ? 1 : 0)} ms`;

function Heat({ cells, finding }: Pick<Detail, "cells" | "finding">) {
  const hosts = [...new Set(cells.map((c) => c.host))].sort();
  return (
    <div className="scroll">
      <table>
        <caption>Mean time of each stage. Color shows how much slower it is than normal.</caption>
        <thead><tr><th scope="col">Host</th>{STAGES.map((s) => <th key={s} scope="col">{s}</th>)}</tr></thead>
        <tbody>
          {hosts.map((host) => (
            <tr key={host}>
              <th scope="row">{host}</th>
              {STAGES.map((stage) => {
                const cell = cells.find((c) => c.host === host && c.stage === stage);
                if (!cell) return <td key={stage}>none</td>;
                const extra = cell.mean_us - cell.usual_us;
                const times = cell.usual_us && extra > 2000 ? cell.mean_us / cell.usual_us : 1;
                const named = finding.stage === stage && (!finding.where || finding.where.value === host);
                return (
                  <td key={stage} className={named ? "named" : undefined}
                      style={{ "--heat": `${Math.min((times - 1) * 24, 60)}%` } as React.CSSProperties}>
                    {ms(cell.mean_us)}
                    <small>{cell.errors > 0 ? `${cell.errors} errors`
                      : times > 1.25 ? `${times.toFixed(1)} times normal` : "normal"}</small>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function App() {
  const [problems, setProblems] = useState<{ id: string; label: string }[]>([]);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [picked, setPicked] = useState<string>();
  const [detail, setDetail] = useState<Detail>();
  const [spans, setSpans] = useState<Span[]>();
  const [traceId, setTraceId] = useState<string>();
  const [problem, setProblem] = useState("");
  const [kind, setKind] = useState("normal");
  const fail = (e: unknown) => setProblem((e as Error).message);

  useEffect(() => { call<{ id: string; label: string }[]>("/problems").then(setProblems).catch(fail); }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await call<Batch[]>("/batches");
      setBatches(list);
      setPicked((now) => now ?? list.find((b) => b.finished)?.batch);
    } catch (e) { fail(e); }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 1000);
    return () => clearInterval(timer);
  }, [refresh]);

  const current = batches.find((b) => b.batch === picked);
  const finished = current?.finished ?? false;
  useEffect(() => {
    setDetail(undefined);
    setSpans(undefined);
    if (!picked || !finished) return;
    // The last spans leave the workers a moment after the batch ends.
    const timer = setTimeout(async () => {
      try {
        const d = await call<Detail>(`/batches/${picked}`);
        setDetail(d);
        if (d.slowest[0]) await open(d.slowest[0].trace_id);
        setProblem("");
      } catch (e) { fail(e); }
    }, 600);
    return () => clearTimeout(timer);
  }, [picked, finished]);

  async function open(id: string) {
    setTraceId(id);
    setSpans(await call<Span[]>(`/traces/${id}`));
  }

  async function start() {
    try {
      const { batch } = await call<{ batch: string }>("/batches", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ problem: kind }),
      });
      await refresh();
      setPicked(batch);
    } catch (e) { fail(e); }
  }

  return (
    <>
      <header>
        <h1>FarmTrace</h1>
        <div className="start">
          <label>Batch{" "}
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              {problems.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </label>
          <button className="primary" onClick={start}>Run it</button>
        </div>
      </header>
      {problem && <p role="alert" className="problem">{problem}</p>}
      <div className="layout">
        <nav aria-label="Batches">
          {batches.map((b) => (
            <button key={b.batch} aria-pressed={b.batch === picked} onClick={() => setPicked(b.batch)}>
              {b.batch.replace(/-[^-]*$/, "").replaceAll("-", " ")}
              <small>{b.finished ? `${b.jobs} jobs${b.ran_again ? `, ${b.ran_again} ran again` : ""}`
                : `${b.done} of ${b.jobs} done`}</small>
            </button>
          ))}
          {!batches.length && <p>No batches yet. Run a normal one first, so there is something to compare with.</p>}
        </nav>
        <main>
          {picked && !finished && <p className="finding">Running. {current?.done ?? 0} of {current?.jobs ?? 0} jobs are done.</p>}
          {detail && (
            <>
              <p className={`finding ${detail.finding.kind === "healthy" ? "good" : "bad"}`}>{detail.finding.text}</p>
              <Heat cells={detail.cells} finding={detail.finding} />
              <h2>Slowest jobs</h2>
              <div className="jobs">
                {detail.slowest.map((s) => (
                  <button key={s.trace_id} aria-pressed={s.trace_id === traceId}
                          onClick={() => open(s.trace_id).catch(fail)}>
                    {s.test}, {ms(s.total_us)}
                  </button>
                ))}
              </div>
              {spans && <Trace spans={spans} />}
            </>
          )}
        </main>
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
