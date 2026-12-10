# The life of a query

This page follows one query from the moment a widget or a tool asks for it to the rows that come back, and names
every check on the way. It is for developers and for reviewers who want to know why a query is safe.

## The path

```mermaid
flowchart TD
  q["query: keys only"] --> shape{"well formed?<br/>zod: closed shape, no free text"}
  shape -- no --> inv["INVALID"]
  shape -- yes --> resolve{"resolve<br/>keys → pack, joins, fan-out, tenant,<br/>time window, scope, hidden keys, capabilities"}
  resolve -- no --> refuse["ResolveError<br/>code, reason,<br/>a key that would work"]
  resolve -- "bound plan" --> limits{"query limits<br/>groups, points, range, rows"}
  limits -- no --> heavy["TOO_HEAVY<br/>with what to ask instead"]
  limits -- yes --> plan["plan<br/>one subquery per entity (SQL sources)"]
  plan --> print["print<br/>quoting, placeholders, time buckets:<br/>one table of rules per database"]
  print -- "{ sql, params }" --> driver["driver<br/>read-only, one statement,<br/>time limit, row cap"]
  driver -- rows --> compute["compute<br/>ratio, change, rolling, running total,<br/>summary over time"]
  compute --> answer["answer<br/>rows, notes, the window,<br/>How this was worked out"]
  refuse -. "the model reads it and tries again" .-> q
  heavy -.-> q
```

Every arrow to the left is a refusal the model reads: it carries a code and, where one exists, the nearest key that
would work. [Letting a model query your database](safe-querying.md) tells the same path as a story.

## Resolve

`resolve` takes a query, the pack and a context (`ctx`: the tenant, the scope, hidden keys, the time "now") and
returns a bound plan or refuses. It:

- finds each key, or refuses with `UNKNOWN_MEASURE`, `UNKNOWN_DIMENSION` or `UNKNOWN_ENTITY` and the nearest key;
- takes the measure's entity as the query's root, and reaches each dimension by the shortest path of
  `many_to_one` and `one_to_one` joins, or refuses (`FANOUT_REFUSED`, `NO_JOIN_PATH`);
- pushes the tenant condition into each entity that declares one, or refuses (`TENANT_REQUIRED`);
- turns a relative window into exact bounds, in the pack's time zone;
- adds the caller's scope and refuses a query the scope cannot narrow (`OUT_OF_SCOPE`);
- refuses a hidden key (`NOT_PERMITTED`), a key the host keeps from the caller (`ACCESS_HIDDEN`), or a key the
  source can't answer right now (`UNAVAILABLE`, with the host's notice);
- refuses what the connector says it cannot do (`NOT_SUPPORTED`).

Every path to a source goes through `resolve`: board widgets, filter menus, explain, and the chat's tools.

## Compile

**SQL sources** plan, then print. The planner builds one subquery per entity over that entity's own table, so a
pack fragment's unqualified column names stay unambiguous under joins. The printer asks a table of rules for
everything that differs between databases: quoting, placeholders, time buckets, week start, JSON access,
percentiles. Nothing above the printer mentions a database by name. See [SQL databases](../sources/sql.md#the-dialect).

The SQL for revenue by country, last 30 days:

```sql
SELECT "customers"."__d_country" AS "group", sum("orders"."__m_revenue") AS "value", count(*) AS "n"
FROM (SELECT *, (total_cents / 100.0) AS "__m_revenue" FROM "orders") AS "orders"
LEFT JOIN (SELECT *, (country) AS "__d_country" FROM "customers") AS "customers"
  ON "orders"."customer_id" = "customers"."id"
WHERE "orders"."placed_at" >= CAST($1 AS TIMESTAMP) AND "orders"."placed_at" < CAST($2 AS TIMESTAMP)
GROUP BY "customers"."__d_country"
ORDER BY "value" DESC NULLS LAST, "group" ASC NULLS LAST
LIMIT 10
```

**Elasticsearch** turns the plan into aggregations. **Superset** turns it into a chart-data request.

## Run

The driver runs the statement read-only, as one statement, under a time limit and a row cap. A result over the cap
is an error, never a shorter answer. See [SQL databases](../sources/sql.md#the-guards-belong-to-the-driver).

## Compute and answer

If the query has compute steps, the engine asks the source for the base numbers (the measure per group and time
bucket). It then runs the steps itself, with the same rules on every source. The answer carries the rows, any notes
("showing the top 12 series"), the window the steps covered, and a plain-words description. See
[The compute step](../features/compute.md).

## The invariants

1. Every identifier in the SQL comes from the pack.
2. Every value from a request is a bound parameter.
3. A declared tenant is always in the condition, or the query does not compile.
4. A `LIMIT` is always there.
5. Read-only, one statement, a time limit and a row cap are applied by the driver, never written into the SQL.
6. Fan-out is refused, not computed.
7. A rate for the whole population and the same rate per group are counted from the same rows.

Property tests check these, and golden files pin what each database is sent.

## In the code

| Step | Where |
|---|---|
| Query schema (the closed shapes) | [`packages/kernel/core/src`](../../packages/kernel/core/src) |
| Resolve | [`packages/kernel/engine/src/resolve.ts`](../../packages/kernel/engine/src/resolve.ts): `resolve` |
| Query limits | [`packages/kernel/policy/src/query-safety.ts`](../../packages/kernel/policy/src/query-safety.ts) (`checkQuery`), applied by [`packages/kernel/engine/src/guard.ts`](../../packages/kernel/engine/src/guard.ts) |
| Plan and print | [`packages/sources/sql/src/plan.ts`](../../packages/sources/sql/src/plan.ts), [`packages/sources/sql/src/print/`](../../packages/sources/sql/src/print) (one file per database) |
| Drivers and their guards | [`packages/sources/sql/src/driver.ts`](../../packages/sources/sql/src/driver.ts), [`packages/sources/sql/src/executors/`](../../packages/sources/sql/src/executors) |
| Compute | [`packages/kernel/engine/src/compute.ts`](../../packages/kernel/engine/src/compute.ts) |
| Plain-words description | [`packages/kernel/engine/src/describe.ts`](../../packages/kernel/engine/src/describe.ts) |

---

**Next:** [The life of a turn](life-of-a-turn.md).

**Related:** [Query format](../reference/query.md) · [Refusal codes](../reference/errors.md) · [Entities and
joins](../concepts/entities.md)
