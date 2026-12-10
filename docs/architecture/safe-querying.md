# Letting a model query your database

This page explains how Lenspack lets a language model answer questions from a database. The model can't read what it
shouldn't, can't write anything, and can't invent a number. It is the page to start from if you need
to explain Lenspack's query side to someone, or review it. Each section is short and links to the page with the
detail.

## The problem

Give a model a database connection and ask it a question, and three things can go wrong:

- **It writes SQL that is wrong but plausible**: a join that counts rows twice, an average of percentages, a filter
  on the wrong column. The number looks fine and nobody can tell.
- **It reads or changes what it shouldn't**: another tenant's rows, a column with people's names, or anything at all
  if the connection can write.
- **It runs something expensive**: a scan of every row ever recorded, or a group per record.

The usual answers are to review every query (which doesn't scale) or to only show fixed dashboards (which isn't a
conversation). Lenspack does something else.

## The idea

**The model only names things a person has already defined. Everything with authority comes from a reviewed file or
from the app the person signed in to, never from the model.**

```mermaid
flowchart LR
  subgraph people["Written and reviewed by people"]
    pack["Pack<br/>entities, measures,<br/>dimensions, joins"]
    defs["Definitions<br/>what a word means here"]
    cfg["Deployment config<br/>limits, budgets, rights"]
  end
  subgraph host["From the host app"]
    who["Who is asking<br/>roles, tenant, row scope"]
  end
  subgraph model["From the model: data in a closed grammar"]
    q["Query<br/>5 shapes, keys only"]
    e["Board edits<br/>10 operations"]
  end
  q --> resolve
  e --> resolve
  pack --> resolve
  defs --> prompt["Prompt"]
  pack --> prompt
  who --> policy["Policy<br/>narrow, never widen"]
  cfg --> policy
  policy --> resolve["Resolve<br/>check every key,<br/>join, scope"]
  resolve -->|"bound plan"| compile["Compile<br/>SQL from the pack only,<br/>values as parameters"]
  resolve -->|"refusal, with a key that would work"| q
  compile --> driver["Driver<br/>read-only, one statement,<br/>time limit, row cap"]
  driver --> db[("Database")]
  db --> compute["Compute<br/>ratios, changes,<br/>averages over time"]
  compute --> answer["Answer<br/>rows, notes, window,<br/>how it was worked out"]
  prompt --> q
```

Read it left to right: the model never sees a table name it could misuse, never writes SQL, and never decides who
the person is. What it sends is checked against the pack and the person's access before anything reaches the
database. A query that can't be answered correctly comes back as a refusal the model can act on.

## The guards

| # | Guard | What it stops | Where it lives | Read more |
|---|---|---|---|---|
| 1 | **The pack**: a closed vocabulary | the model naming a table, column or formula nobody reviewed | [`pack.ts`](../../packages/kernel/pack/src/pack.ts), [`catalogue.ts`](../../packages/kernel/pack/src/catalogue.ts) | [Packs](../concepts/packs.md), [A pack, part by part](../concepts/pack-anatomy.md) |
| 2 | **The query grammar**: five shapes, no free text | free-form SQL, URLs, markup | [`packages/kernel/core`](../../packages/kernel/core/src) | [Queries](../concepts/queries.md) |
| 3 | **Policy**: the host says who, Lenspack only narrows | reading another person's rows or hidden fields | [`policy/src/index.ts`](../../packages/kernel/policy/src/index.ts) (`decide`) | [Policy](../concepts/policy.md) |
| 4 | **Resolve**: every key, join and scope checked | double counting, missing tenant, hidden keys | [`engine/src/resolve.ts`](../../packages/kernel/engine/src/resolve.ts) | [The life of a query](life-of-a-query.md) |
| 5 | **Query limits**: cost checked before sending | grouping by an id, an hourly series over years | [`query-safety.ts`](../../packages/kernel/policy/src/query-safety.ts) decides, [`guard.ts`](../../packages/kernel/engine/src/guard.ts) applies | [Query safety](../operating/query-safety.md) |
| 6 | **Compile**: SQL printed from the pack | injection, unbounded results | [`sql/src/plan.ts`](../../packages/sources/sql/src/plan.ts), [`print/`](../../packages/sources/sql/src/print) | [SQL databases](../sources/sql.md) |
| 7 | **The driver and the database role** | writes, several statements, runaway queries | [`sql/src/executors/`](../../packages/sources/sql/src/executors) | [The guards belong to the driver](../sources/sql.md#the-guards-belong-to-the-driver) |
| 8 | **Compute**: arithmetic after the database | the model doing sums in its head | [`engine/src/compute.ts`](../../packages/kernel/engine/src/compute.ts) | [The compute step](../features/compute.md) |

Before any of this, the turn itself is gated. A person who may read no data, or who is over a question limit or the
day's budget, gets an answer without a model being called. See [The life of a turn](life-of-a-turn.md).

### 1. The pack: people define the vocabulary

A pack is one YAML file. It names:

- the **entities**: tables, with what one row is;
- the **measures**: what can be counted or added;
- the **dimensions**: what can be grouped or filtered by;
- how the entities join.

A person who knows the data writes it and reviews changes like a database migration.

The model gets the pack's *catalogue*: keys, labels, hints and synonyms. It never sees the SQL behind a measure and
cannot add one. If it asks for something that isn't declared, it gets a refusal naming the nearest key that exists.

Two habits keep packs safe and small:

- **Simple base measures.** Declare counts and sums. Rates, changes and averages are worked out by the compute step
  (guard 8), so nobody needs a measure per question.
- **Correctness inside the measure.** Rules that must always hold (leave out test records, count each person once)
  go in the measure's own filter, so no query can forget them.

See [Packs](../concepts/packs.md), [A pack, part by part](../concepts/pack-anatomy.md) (one complete pack, annotated,
and exactly what the model reads from it), [Entities and joins](../concepts/entities.md) and
[Measures](../concepts/measures.md).

### 2. The query grammar: data, not code

A query is a small JSON document in one of five shapes: a **value**, a **breakdown**, a **series**, a list of
**rows**, or **points** on a map. Every string in it must be a pack key. Board changes are ten edit operations,
each checked by its schema. There is no field that holds free text, and no operation that replaces a whole board.

```json
{ "kind": "breakdown", "dimension": "country", "measure": "revenue", "time": { "last": "30d" }, "limit": 10 }
```

See [Queries](../concepts/queries.md), [Query format](../reference/query.md) and
[Board format](../reference/board.md).

### 3. Policy: the host decides who, Lenspack only narrows

The app the person signed in to (Superset, Lenspack's own server, your app) says who they are and what it already
allows. Lenspack's own rules can hide more keys and add row filters, but never widen. The result is a context that
every query carries: the person's row scope and the keys hidden from them.

**When Lenspack can't tell, it shows less.** A row-level rule it can't translate keeps the whole dataset from that
person; if the host can't be asked, the person sees nothing until it can.

See [Policy](../concepts/policy.md) and [Who sees what](../access/README.md).

### 4. Resolve: the check every query goes through

`resolve` binds each key to the pack, finds the join path, and refuses anything it can't answer correctly:

- a key the pack doesn't have: `UNKNOWN_MEASURE`, with the nearest key;
- a join that would count rows more than once: `FANOUT_REFUSED`, with the measure or dimension that would work;
- an entity with a tenant column and no tenant: `TENANT_REQUIRED`;
- a key hidden from this person: `NOT_PERMITTED` or `ACCESS_HIDDEN`;
- a query the person's scope can't narrow: `OUT_OF_SCOPE`.

Board widgets, filter menus and the chat's tools all go through it. There is no other path to a source.

See [The life of a query](life-of-a-query.md) and [Refusal codes](../reference/errors.md).

### 5. Query limits: cost is checked before sending

Some valid questions are still too heavy. Examples: a breakdown by a column with one value per record, an hourly
series over two years, or no time range on a table of every visit. Each query is checked against limits before it
is sent; one past a limit is refused with `TOO_HEAVY` and a plain suggestion ("use days instead of hours"). A
question can also send only so many queries.

See [Query safety](../operating/query-safety.md).

### 6 and 7. Compile and run: the database adapter

Lenspack talks to each kind of database through an adapter:

- **SQL databases** (Postgres, ClickHouse, DuckDB, SQLite, MySQL) share one planner and printer. Each database adds
  only a table of rules (quoting, time buckets, placeholders) and a **driver**.
- **Elasticsearch** and **Superset** have their own **connectors**, which turn the same checked plan into
  aggregations or a chart-data request.

Whatever the adapter, the compiled query keeps these promises, and property tests check them on every build:

1. every identifier in the SQL comes from the pack;
2. every value from a request is a bound parameter;
3. a declared tenant is always in the condition, or the query doesn't compile;
4. there is always a `LIMIT`.

The **driver**, not the SQL text, then makes every statement read-only, exactly one statement, under a time limit
and a row cap. A result over the cap is an error, never a shorter answer, because a cut-off list reads like a whole
one. In production, give the connection a database role that can only read: it is the second guard if the first
ever missed something.

See [Sources](../concepts/sources.md), [SQL databases](../sources/sql.md) and
[Write a source](../extending/write-a-source.md).

### 8. Compute: the model never does arithmetic

People ask for "units per order", "the 7-day average" or "the average daily change per country". None of these needs
a new measure or model arithmetic. The query carries up to four compute steps (`ratio`, `change`, `rolling`,
`running_total`, `over_time`). The engine runs them on numbers the database already aggregated. One set of rules for
zeros, gaps and time windows applies on every source.

See [The compute step](../features/compute.md).

## Refusals

Refusals are designed to be read by the model. Each carries a code, a reason in plain words and the nearest key that
would work, so the model usually recovers in the same turn:

```mermaid
sequenceDiagram
  participant P as Person
  participant M as Model
  participant L as Lenspack
  participant D as Database
  P->>M: Revenue by product category?
  M->>L: query breakdown, measure revenue, dimension category
  L-->>M: FANOUT_REFUSED: category is on products, many rows per order, so an order-level sum would multiply. Use item_revenue.
  M->>L: query breakdown, measure item_revenue, dimension category
  L->>D: one checked, read-only statement
  D-->>L: aggregated rows
  L-->>M: rows, notes, how it was worked out
  M-->>P: Line revenue by category, and why it is counted per line
```

This is the commerce example pack (`pnpm seed commerce`); [Entities and joins](../concepts/entities.md#fan-out)
explains the refusal.

If no recovery is possible, the reply says what the data can't answer and offers the nearest thing it can. The
evals score such replies as right. See [Evaluating Lenspack](../evals/README.md).

## One turn

A chat message becomes one **turn**. First come who is asking and the gates (no data, question limits, budget). Then
a saved answer, if one fits. Otherwise the prompt is built (the catalogue, the definitions, the current board), and
the model calls [tools](../reference/tools.md) in a loop, up to a step limit. Edits go to a staged copy of the board, a reviewer model checks them, and only then are they
saved. Every turn leaves an audit line with its tool calls, outcome and cost.

See [The life of a turn](life-of-a-turn.md) and [Turns](../concepts/turns.md). How edits are checked, reviewed and
undone is in [Letting a model change a dashboard](safe-editing.md).

## Inside Superset

Many deployments run Lenspack inside Apache Superset. There, Superset plays two parts:

- **The source.** The pack is built from Superset's datasets: saved metrics become measures and columns become
  dimensions. Queries go out as Superset chart-data requests, so the numbers match Superset's own charts.
- **The host.** The person's Superset sign-in says who they are, and their Superset dataset access, row-level
  security and dashboard rights narrow every answer, under the same rule: when in doubt, show less.

The guards above apply unchanged. Every control Lenspack applies there (datasets, row-level security, dashboards,
edit rights, tabs) is listed on [What Lenspack enforces inside Superset](../hosts/superset/controls.md). The detail
is in [Apache Superset](../hosts/superset/README.md),
[Datasets and dashboards](../hosts/superset/datasets-and-dashboards.md) and
[Access inside Superset](../access/superset.md).

## What this design does not catch

The guards make sure every number came from a reviewed definition, through a checked query, for someone allowed to
see it. They can't make sure the definition is the right one, that the model read the answer correctly, or that the
data itself is right:

- a measure that adds up each day's count counts a child seen on two days twice, and resolve can't know;
- a model can quote the first page of a long list as if it were all of it;
- two places with the same name are merged by any query that groups by name.

That is what evals are for. See [Evaluating Lenspack](../evals/README.md) and the
[catalogue of failures](../evals/failure-modes.md) found so far.

---

**Next:** [Letting a model change a dashboard](safe-editing.md). The formal version of this page is [Why the model cannot break things](safety.md).

**Related:** [Architecture overview](README.md) · [The kernel](kernel.md) · [The life of a query](life-of-a-query.md) ·
[The life of a turn](life-of-a-turn.md) · [Evaluating Lenspack](../evals/README.md)
