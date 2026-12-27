import { expect, test } from "vitest";
import { outline, type Span } from "../web/Trace.tsx";

const span = (span_id: string, parent_id: string | null): Span =>
  ({ span_id, parent_id, name: span_id, start_us: 0, dur_us: 1, host: "h", attempt: 1, error: null });

test("steps are nested under their parent", () => {
  const list = outline([span("submit", null), span("job", "submit"), span("fetch", "job")]);
  expect(list.map((o) => [o.span.name, o.depth])).toEqual([["submit", 0], ["job", 1], ["fetch", 2]]);
});

test("a step whose parent has not arrived is still shown", () => {
  expect(outline([span("fetch", "missing")])).toHaveLength(1);
});
