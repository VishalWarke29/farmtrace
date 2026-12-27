export interface Span {
  span_id: string;
  parent_id: string | null;
  name: string;
  start_us: number;
  dur_us: number;
  host: string;
  attempt: number | null;
  error: string | null;
}

/** Spans in reading order, each with its depth below the first span. */
export function outline(spans: Span[]) {
  const known = new Set(spans.map((s) => s.span_id));
  const out: { span: Span; depth: number }[] = [];
  const add = (parent: string | null, depth: number) => {
    for (const span of spans) {
      const above = span.parent_id && known.has(span.parent_id) ? span.parent_id : null;
      if (above !== parent) continue;
      out.push({ span, depth });
      add(span.span_id, depth + 1);
    }
  };
  add(null, 0);
  return out;
}

export function Trace({ spans }: { spans: Span[] }) {
  const start = Math.min(...spans.map((s) => s.start_us));
  const length = Math.max(...spans.map((s) => s.start_us + s.dur_us)) - start || 1;
  return (
    <ol className="trace" aria-label="Steps of this job over time">
      {outline(spans).map(({ span, depth }) => (
        <li key={span.span_id}>
          <span style={{ paddingLeft: depth * 14 }}>{span.name}
            {span.name === "job" && <small>{span.host}, attempt {span.attempt}</small>}</span>
          <span className="lane">
            <i className={span.error ? "error" : span.name === "queue" || span.name === "license" ? "wait" : "run"}
               style={{ left: `${((span.start_us - start) / length) * 100}%`,
                        width: `max(2px, ${(span.dur_us / length) * 100}%)` }} />
          </span>
          <span className="time">{(span.dur_us / 1000).toFixed(1)} ms</span>
          {span.error && span.name !== "job" && <em>{span.error}</em>}
        </li>
      ))}
    </ol>
  );
}
