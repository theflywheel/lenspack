import type { CatalogueMeasure, Grain } from "./catalogue";
import { type Compute, type ComputeStep, type MeasuredQuery, type Problem, type Query, measured } from "./schema";

// The rules a compute obeys: which steps go where, what the grain is, and what
// may be added up. A board check and the engine both ask computeProblem, each
// passing what it knows of the measure (the catalogue's entry, or the pack's).

/** Steps that read the time buckets: everything but a ratio. */
export const overTime = (step: ComputeStep) => step.op !== "ratio";

/** The time buckets a query's steps run over: a series' own grain, or the one its compute names. */
export function computeGrain(query: MeasuredQuery): Grain | undefined {
  return query.kind === "series" ? query.grain : query.compute?.grain;
}

const ADJECTIVE: Record<Grain, string> = { hour: "hourly", day: "daily", week: "weekly", month: "monthly", quarter: "quarterly", year: "yearly" };
const ON: Record<Grain, string> = { hour: "hour-on-hour", day: "day-on-day", week: "week-on-week", month: "month-on-month", quarter: "quarter-on-quarter", year: "year-on-year" };
export const grainWords = (grain: Grain) => ({ adjective: ADJECTIVE[grain], on: ON[grain], plural: `${grain}s` });

/**
 * What is wrong with a query's compute, in words that say what would work, or
 * null. `measure` is the query's measure as the catalogue or the pack describes
 * it; without its nature, only what the steps themselves make of it is checked.
 */
export function computeProblem(query: Query, measure?: Pick<CatalogueMeasure, "format" | "nature"> | null): Problem | null {
  if (!measured(query) || !query.compute) return null;
  const { steps } = query.compute;
  const timed = steps.some(overTime);
  const kind = query.kind;
  if (kind === "breakdown" && (query.compare || query.share || query.other))
    return { error: "A computed breakdown has no previous period, share or Other row; for a change over time, use the change step", hint: "change" };
  if (kind === "value" && query.compare) return { error: "A computed value has no previous-period comparison; for a change over time, use a series with the change step", hint: "change" };
  if (query.measures?.length && kind === "series" && query.by)
    return { error: `A split series draws one measure. Ask "${query.measure}" with these steps split by ${query.by}, and each further measure in a query of its own`, hint: "measures" };
  for (const [i, s] of steps.entries()) {
    if (s.op === "ratio" && i > 0) return { error: "A ratio comes first: it divides the two measures at the query's own grain, before any step over time", hint: "ratio" };
    if (s.op === "over_time" && i < steps.length - 1) return { error: `"${s.fn}" over time collapses the time buckets into one number, so it is the last step`, hint: s.fn };
  }
  const ratio = steps.find((s) => s.op === "ratio");
  if (ratio) {
    if (ratio.to === query.measure) return { error: `A ratio of "${query.measure}" to itself is always 1; name another measure` };
  }
  const last = steps.at(-1)!;
  if (kind === "series") {
    if (last.op === "over_time")
      return {
        error: `A series keeps its time buckets, so it ends with no summary step. Ask the same series again without "${last.fn}"${query.by ? `. For one ${last.fn} per ${query.by} instead, ask a breakdown by ${query.by} with the same steps and grain "${query.grain}"` : ""}`,
        hint: "series",
      };
    if (query.compute.grain && query.compute.grain !== query.grain) return { error: `The steps run over the series' own buckets: grain "${query.grain}", not "${query.compute.grain}"`, hint: query.grain };
  } else if (timed) {
    if (!query.compute.grain) return { error: "Steps over time need a grain: the time buckets they run over, e.g. day for a daily average", hint: "day" };
    if (last.op !== "over_time")
      return { error: `A ${kind} shows one number${kind === "breakdown" ? " per group" : ""}, so steps over time end with a summary of the buckets: mean, sum, min, max, median or last. For the buckets themselves, ask a series`, hint: "mean" };
    if (kind === "breakdown" && query.by) return { error: "A breakdown with steps over time groups by one dimension; drop the split, or ask a series split by it", hint: "series" };
  } else if (query.compute.grain) {
    return { error: "A ratio alone is computed per group, not per time bucket, so it takes no grain; drop the grain, or add a step over time" };
  }
  return addingProblem(query, measure);
}

/**
 * A computed query with further measures, as the queries that answer it (docs/features/compute.md, "Several
 * measures in one question"). The steps belong to the first measure (`primary`). A ratio's divisor listed again
 * in measures is just the divisor. The ratio's own two measures come back as plain figures beside it (`plain`:
 * the same groups, filters and time range, no steps). Any other further measure gets the same steps over time,
 * without the ratio, each run on its own so its own rules apply (`stepped`); with no step over time it is a
 * plain figure too. Meant for a query that has both further measures and steps.
 */
export type ComputedParts = { primary: MeasuredQuery; plain: { query: MeasuredQuery; keys: string[] } | null; stepped: { key: string; query: MeasuredQuery }[] };

export function computedParts(query: MeasuredQuery): ComputedParts {
  const { measures, ...rest } = query;
  const primary = rest as MeasuredQuery;
  const compute = query.compute!;
  const ratio = compute.steps.find((s) => s.op === "ratio");
  const timed = compute.steps.filter(overTime);
  const others = [...new Set((measures ?? []).filter((k) => k !== query.measure && k !== ratio?.to))];
  const plainKeys = [...(ratio ? [ratio.to] : []), ...(timed.length ? [] : others)];
  let plain: ComputedParts["plain"] = null;
  if (plainKeys.length) {
    // The same question without steps: a series keeps its own grain; a breakdown or value has no compute grain to keep.
    const { compute: _compute, ...bare } = primary;
    plain = { query: { ...bare, measures: plainKeys } as MeasuredQuery, keys: plainKeys };
  }
  const stepped = timed.length ? others.map((key) => ({ key, query: { ...primary, measure: key, compute: { ...compute, steps: timed } } as MeasuredQuery })) : [];
  return { primary, plain, stepped };
}

/** A further measure's refusal, said so the model knows exactly what to ask instead. */
export const furtherMeasureWords = (key: string, why: string) => `"${key}", a further measure here, cannot be answered with these steps: ${why}. Ask "${key}" in a query of its own, or drop it from measures`;

/**
 * Why a widget's computed query cannot carry further measures, or null. A question may ask for several figures at
 * once (computedParts); a widget draws one computed measure, so the extra ones go in widgets of their own.
 */
export function computedWidgetProblem(query: Query): Problem | null {
  if (!measured(query) || !query.compute || !query.measures?.length) return null;
  const ratio = query.compute.steps.find((s) => s.op === "ratio");
  const others = query.measures.filter((k) => k !== ratio?.to && k !== query.measure);
  const divisor = ratio && query.measures.includes(ratio.to) ? `"${ratio.to}" is already the ratio's divisor, so drop it from measures.` : "";
  const rest = others.length
    ? `A widget with compute steps draws one measure: keep "${query.measure}" with its steps in this widget, and add ${others.map((k) => `"${k}"`).join(", ")} as ${others.length === 1 ? "a widget of its" : "widgets of their"} own.`
    : "";
  return { error: [divisor, rest].filter(Boolean).join(" "), hint: "measures" };
}

/**
 * The never-add-up rule (docs/features/compute.md): a sum over time, a rolling sum or a
 * running total only of numbers that add up. A count or a sum does, and so does
 * a plain change of one; a percentage, an average, a distinct count, a ratio, a
 * % change, a rolling window or a running total does not.
 */
function addingProblem(query: MeasuredQuery, measure?: Pick<CatalogueMeasure, "format" | "nature"> | null): Problem | null {
  const name = `"${query.measure}"`;
  // What the numbers are before each step, and why they stopped adding up. Unknown: no refusal on the measure's own account.
  let nature = measure?.format === "percent" ? "percent" : measure?.nature;
  let why = "";
  for (const s of query.compute!.steps) {
    const adding = s.op === "running_total" || (s.op === "rolling" && s.fn === "sum") || (s.op === "over_time" && s.fn === "sum");
    if (adding && nature !== undefined && nature !== "adds") {
      const alternative = s.op === "running_total" ? "Use last for the latest value, or mean for the average" : "Use mean (or min, max, median) instead";
      const reason =
        why ||
        (nature === "distinct"
          ? `${name} is a distinct count: one key seen on two ${grainWords(computeGrain(query) ?? "day").plural} would count twice, so it is not added up over time (ask for it over the whole window, without steps, for the distinct count of the period)`
          : nature === "percent"
            ? `${name} is a percentage, and a percentage is never added up`
            : `${name} is an average or another level (not a count or a sum), which does not add up over time`);
      return { error: `${reason}. ${alternative}`, hint: "mean" };
    }
    if (s.op === "ratio") [nature, why] = ["level", "A ratio is never added up"];
    else if (s.op === "change") [nature, why] = s.percent ? ["level", "A percentage change is never added up"] : ["adds", ""];
    else if (s.op === "rolling") [nature, why] = ["level", s.fn === "mean" ? "A rolling average is never added up" : "A rolling sum is not added up again: every record would count several times"];
    else if (s.op === "running_total") [nature, why] = ["level", "A running total is not added up again"];
  }
  return null;
}

/** The steps in a few words, for the board summary: "→ % change per day, then mean". */
export function describeCompute(query: MeasuredQuery): string {
  const c: Compute | undefined = query.compute;
  if (!c) return "";
  const grain = computeGrain(query);
  const words = c.steps.map((s) => {
    switch (s.op) {
      case "ratio":
        return `over ${s.to}${s.percent ? " (%)" : ""}`;
      case "change":
        return `${s.percent ? "% " : ""}change${grain ? ` per ${grain}` : ""}`;
      case "rolling":
        return `rolling ${s.fn} of ${s.window} ${grain ? `${grain}s` : "buckets"}`;
      case "running_total":
        return "running total";
      case "over_time":
        return `${s.fn} over ${grain ? `${grain}s` : "time"}`;
    }
  });
  return ` → ${words.join(", then ")}`;
}
