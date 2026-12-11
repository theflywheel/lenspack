# The compute step

This page explains compute steps: rates, changes, rolling averages, running totals and summaries per group, worked
out by Lenspack on numbers the source has already counted. It is for pack authors, admins checking an answer, and
anyone building widgets by hand.

A pack defines simple measures: orders placed, revenue, units sold. People ask for more than that: units per
order, a day-on-day change, a 7-day average, the average daily change per country. None of these needs a new
measure. Each is ordinary arithmetic on numbers the source has already aggregated.

A query can carry `compute`: a short list of steps run in order on the source's answer. The model still never
writes SQL, and every number still comes from the source. The steps only combine those aggregated numbers, in
plain TypeScript in the engine, the same way for every source (SQL databases, Elasticsearch, Superset).

```ts
compute?: {
  grain?: "hour" | "day" | "week" | "month" | "quarter" | "year"; // the time buckets the steps run over
  steps: Step[];                                                   // 1 to 4, in order
}
```

`compute` is allowed on `breakdown`, `series` and `value` queries.

## The steps

| step | what it does | example |
|---|---|---|
| `{ op: "ratio", to: m, percent? }` | the measure divided by measure `m`, per group (and per time bucket) | units sold per order |
| `{ op: "change", percent? }` | each time bucket against the bucket just before it: the difference, or the relative change | day-on-day % change |
| `{ op: "rolling", fn: "mean" \| "sum", window: n }` | each time bucket with the `n - 1` before it, averaged or added | 7-day average |
| `{ op: "running_total" }` | the total so far, from the first bucket shown | revenue so far this month |
| `{ op: "over_time", fn }` | the time buckets of each group as one number: `mean`, `sum`, `min`, `max`, `median` or `last` | average orders per day |

Where each step may go:

- `ratio` comes first. It divides the two measures at the query's own grain, before any step over time.
- `over_time` comes last. It collapses the time buckets, so it ends a `breakdown` (one number per group) or a
  `value` (one number). A `series` keeps its buckets and never ends with it.
- The other steps work on time buckets. A `series` runs them over its own grain. A `breakdown` or `value` must name
  the grain in `compute.grain`: there is no default, because "average per day" and "average per week" are
  different numbers.
- A computed query has no `compare`, `share` or `other`, and a computed breakdown with steps over time groups by one
  dimension (no `by`). A question may list further `measures`; see
  [Several measures in one question](#several-measures-in-one-question). A widget draws one computed measure.

The query's kind is the shape of the answer. A computed `breakdown` draws as bars or a table, a computed `series`
as a line, a computed `value` as a single number.

A KPI is one number. Over a `series` it shows the latest bucket, with the trend where the host draws one. A summary
of the buckets (the average per day, the total over the weeks) is a `value` whose steps end with `over_time`. So it
follows the rules below like any other computed number.

Boards saved by older releases may carry an `aggregate` field on a KPI. It is read as a computed `value` when the
board loads; see [Upgrading](../operating/upgrading.md#kpis-saved-with-aggregate).

## Examples

These use the `commerce` example pack (`pnpm seed commerce`): `orders`, `revenue` and `units` are simple measures, and
`country` is a dimension.

**Average orders per day, by country**, last month. The source answers orders per country and day; the engine
averages each country's days.

```json
{ "kind": "breakdown", "dimension": "country", "measure": "orders", "time": { "period": "month", "offset": -1 },
  "compute": { "grain": "day", "steps": [{ "op": "over_time", "fn": "mean" }] } }
```

**Day-on-day % change in revenue**, as a line:

```json
{ "kind": "series", "measure": "revenue", "grain": "day", "time": { "last": "30d" },
  "compute": { "steps": [{ "op": "change", "percent": true }] } }
```

**A 7-day rolling average of orders**, as a line:

```json
{ "kind": "series", "measure": "orders", "grain": "day", "time": { "last": "90d" },
  "compute": { "steps": [{ "op": "rolling", "fn": "mean", "window": 7 }] } }
```

**Average day-on-day % change in revenue, by country**: the change per country and day, then its average per
country.

```json
{ "kind": "breakdown", "dimension": "country", "measure": "revenue", "time": { "last": "30d" },
  "compute": { "grain": "day", "steps": [{ "op": "change", "percent": true }, { "op": "over_time", "fn": "mean" }] } }
```

**Units sold per order, by country**: one measure divided by another, per group.

```json
{ "kind": "breakdown", "dimension": "country", "measure": "units",
  "compute": { "steps": [{ "op": "ratio", "to": "orders" }] } }
```

The agent's tools take the same steps as one string, like filters: `compute: "pct_change, mean"` with
`grain: day`. They also accept `change`, `rolling_mean 7`, `rolling_sum 7`, `running_total`, `ratio orders`, and
a closing `mean`, `sum`, `min`, `max`, `median` or `last`.

## Several measures in one question

People often want a rate and the numbers behind it at once: "units per order, and how many orders?". A question can
list further `measures` next to its steps, and every figure comes back in one answer. The steps belong to the first
measure (`measure`). Each further figure sits in the row's `values`, under its key.

- **The ratio's own figures.** If a further measure is the ratio's divisor (`ratio orders` with `orders` also in
  `measures`), it is simply the divisor. The answer gives the ratio, and both numbers it divided: the first measure
  and the divisor, as plain figures over the same groups and time range.
- **Other further measures, with steps over time.** Each one gets the same steps over time, but not the ratio. It is
  worked out on its own, so its own rules apply. An average per day runs over that measure's own days, not the first
  measure's. No bucket goes past now. A measure that does not add up is never added up.
- **Other further measures, with only a ratio.** Each one is a plain figure over the same groups and time range.
- **What is still refused.** A further measure the steps cannot take (a `sum` over time of an average) is refused,
  and the refusal names it and says to ask it in a query of its own or drop it. A split series (`by`) still draws one
  measure.

The answer's notes say which figure is which: "orders and units are the two figures the ratio divides", or "units is
average daily units: …, averaged over 20 days, …".

**Units per order, with both figures**, in the `commerce` pack:

```json
{ "kind": "value", "measure": "units", "measures": ["orders"],
  "compute": { "steps": [{ "op": "ratio", "to": "orders" }] } }
```

The row's value is units per order, and its `values` holds `units` and `orders`.

A widget still draws one computed measure. Adding one with further measures is refused, and the refusal says what to
do: drop the divisor from `measures`, and give each other measure a widget of its own.

## How zeros and gaps are treated

These rules are the same on every source, and the answer says which ones applied (the `computed` text below).

- **The window is the measure's own days.** A summary (`over_time`) runs from the first bucket where the measure has
  a value to the last, in the pack's time zone. A bucket of 0 for a count or a sum is not a value here. So rows
  that are only of another measure (in a ratio, days with orders but no units) do not stretch the window. Nor do days
  of 0 at either end. The window is the same for every group, so each group is averaged over the same days. With a time
  range, the window stays inside it; when no bucket in the range has a value, the window is the whole range. A
  series with a time range runs over the whole range; with none, over the measure's own buckets, like a summary.
- **Never past now.** No window goes past the bucket holding the current time in the pack's time zone (today, for
  days). A row dated later is not counted, and the answer says so.
- **Empty buckets.** Inside the window the steps run over every bucket. A bucket with no records is **0 for a
  count, a sum or a distinct count** (nothing happened). For anything else (an average, a percentile, a ratio) it
  **has no value** and is skipped.
- **A ratio is taken wherever either measure has rows.** A group or bucket where the divisor has rows and the
  numerator has none is 0 for a count or a sum (nothing happened). It has no value for anything else.
- **Zero or missing bases are skipped, never counted as 0 or as infinite.** A ratio whose divisor is 0 or missing has
  no value. A % change from 0 has no value. A change from or to a bucket with no value has no value.
- **The first bucket changes from the bucket before it.** With a time range, the source is also asked for one
  bucket before the range. So the window's first bucket has one to change from, even at the start of the range. That
  extra bucket is read only for this change, and is not shown or counted. With no time range there is no bucket before the first,
  so the first bucket has no change.
- **A rolling window is full or nothing.** The first `window - 1` buckets of the window are left out of the answer,
  and a window that contains a bucket with no value has no value.
- **A running total** starts at the first bucket shown; a bucket with no value adds nothing.
- **A summary skips buckets with no value.** A group with none has no value and sorts last.
- **Ratios and percentages are never added up.** `sum` over time, `rolling` sums and running totals are refused for
  a percentage, an average, a ratio, a % change, a rolling average or a running total. A distinct count is not
  added up either (one key seen on two days would count twice). Nor is a count or sum taken per key (users with 3+
  sessions). Use `mean`, or ask for it over the whole window without steps. The rule is checked when a widget is
  added or changed, and again when it is run. The same rule decides which measures take a share or an Other row.
- **Relative change** is `(this - before) / |before|`, as the previous-period comparison already computes it.

## Size

The source is asked for the base grain: the measure per group and time bucket, for every group (not a top few),
at most 20,000 numbers. An answer that would be larger, or that the source says it cut, is refused with a way
forward: a shorter time range, a coarser grain, a filter. It is never computed from part of the data. A split series
still shows its top 12 series, ranked by the measure's total.

## Not yet

Planned additions, each worked out by the engine after the source answers, so every source gets them at once:

- **a filter on a group's value**: "countries with a refund rate above 5%", not just "the worst 10";
- **a summary across groups**: "how many countries are above 5%", "the average across countries";
- **a previous-period comparison of a ratio, per group**: "which countries improved since yesterday";
- **periods from a calendar of your own**: "since the sale began", "this sale against the last one".

## In words

Every computed answer carries a name for its numbers and the rules it followed, in plain words:

```
label:    average day-on-day % change in revenue
computed: average day-on-day % change in revenue: a day with no records counts as 0; the first day
          changes from the day before it, even when that is before the time range; a change from 0 has no
          percentage and is skipped; days without a value are skipped in the average; averaged over 20 days,
          2026-03-01 to 2026-03-20 (the first to the last day with revenue in the time range)
```

The answer also carries the window itself, `window: { from, to, buckets, grain }`: the first and last bucket, named
as the rows name them, and how many. So a reply can say "averaged over 20 days, 1 to 20 March".

The chart and table use the label; the agent's `query` tool returns `computed`, and `explain` starts with the rules
(the window is known only once the source has answered).

## Inside Superset

A computed widget saved to a Superset dashboard is kept as an ordinary Superset chart, and Superset redraws it
with its own arithmetic. Lenspack saves it only when Superset's chart gives the same number, and refuses it
otherwise, with the nearest chart Superset keeps exactly. The chat still answers every computed question. See
[Computed charts in Superset](../hosts/superset/computed-charts.md).

---

**Next:** [How this was worked out](explain.md).

**Related:** [Measures and the compute step](../concepts/measures.md) · [Query format](../reference/query.md#compute) ·
[How this was worked out](explain.md)
