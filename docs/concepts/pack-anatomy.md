# A pack, part by part

This page takes one complete pack apart: every section, what it declares, who reads it, and where the code that reads
it lives. It is for anyone writing or reviewing a pack, or explaining what one is. Why packs exist is in
[Packs](packs.md); every key is in the [Pack file reference](../reference/pack.md).

The example is the shop that ships with the repository:
[`examples/commerce/pack.yaml`](../../examples/commerce/pack.yaml). Seed it with `pnpm seed commerce`.

## The terms

| Word | What it is | In the shop | The question it answers |
|---|---|---|---|
| **Pack** | one reviewed file that describes a dataset, so a model can ask for numbers by name | `commerce` | what may be asked at all? |
| **Entity** | one table, with its **grain**: what one row is | `orders`: one row per order | what is being counted? |
| **Measure** | a number worked out over an entity's rows: a count, a sum, an average | `revenue`: sum of order totals | how much, how many? |
| **Dimension** | a column to group or filter by | `country`, `channel`, `category` | broken down by what? |
| **Join** | how two entities link, and in which direction | each order has one customer; each order has many lines | which groupings are safe? |

Put together: a question names a **measure** and maybe a **dimension**. The measure's **entity** is where counting
happens. A **join** lets a dimension on another entity be used, but only toward the "one" side: grouping orders by
country (one customer per order) is safe, while grouping orders by product category (many lines per order) would count
orders twice, so it is refused.

## The data it describes

Four tables: customers place orders, an order has lines, a line is for one product.

```mermaid
erDiagram
  customers ||--o{ orders : places
  orders ||--|{ order_items : "has lines"
  products ||--o{ order_items : "appears on"
  customers {
    dimension country "market, region"
    dimension segment
    measure customers "count"
  }
  orders {
    time placed_at
    dimension status
    dimension channel
    measure orders "count"
    measure revenue "sum of total_cents / 100"
    measure aov "revenue / orders"
    measure refund_rate "share refunded"
    measure p90_order "90th percentile"
  }
  order_items {
    measure units "sum of qty"
    measure item_revenue "sum of qty x unit price"
  }
  products {
    dimension category
  }
```

Each box is an **entity**. Inside it are the **dimensions** (what you can group by) and **measures** (what you can
count or add up) that live on it. The lines are the **joins**, with their direction.

## The pack, annotated

```yaml
# ── Header ─────────────────────────────────────────────────────────────────────
pack: commerce                  # the pack's id: in URLs (/api/commerce/…) and in every board built on it
version: 1                      # bump when keys change; boards record the version they were built against
description: A small online shop — a classic star schema with money, ratios and a fan-out trap.
# timeZone: Europe/Lisbon       # where days start; UTC when absent

# ── Entities: one per table, with its grain and its joins ─────────────────────
entities:
  orders:
    source: orders              # the table (or view). Only the pack names tables; the model never sees this
    grain: one row per order    # shown to the model: a measure is always counted at its entity's grain
    time: placed_at             # the column series, windows and comparisons use
    joins:
      - { to: customers,   on: orders.customer_id = customers.id,  type: many_to_one }  # safe: one customer per order
      - { to: order_items, on: order_items.order_id = orders.id,   type: one_to_many }  # the fan-out direction
  customers:
    source: customers
    grain: one row per customer
    time: signed_up_at
  products:
    source: products
    grain: one row per product
  order_items:
    source: order_items
    grain: one row per line on an order
    joins:
      - { to: orders,   on: order_items.order_id = orders.id,     type: many_to_one }
      - { to: products, on: order_items.product_id = products.id, type: many_to_one }

# ── Dimensions: what you group and filter by ──────────────────────────────────
dimensions:
  - { key: country,  entity: customers, sql: country,  label: Country,
      synonyms: [market, region],                       # words people use; the model searches them
      hint: ISO-3166 alpha-2 of the shipping address. } # one line the model reads
  - { key: segment,  entity: customers, sql: segment,  label: Customer segment, type: enum }
  - { key: status,   entity: orders,    sql: status,   label: Order status,     type: enum }
  - { key: channel,  entity: orders,    sql: channel,  label: Sales channel,    type: enum, synonyms: [source] }
  - { key: category, entity: products,  sql: category, label: Product category }
  - { key: placed,   entity: orders,    sql: placed_at, label: Order date, type: time, grains: [day, week, month, quarter] }

# ── Measures: what you count or add up ────────────────────────────────────────
measures:
  - { key: orders,  entity: orders, agg: count, label: Orders }
  - { key: revenue, entity: orders, agg: sum, sql: total_cents / 100.0,     # a fragment: trusted, reviewed code
      format: currency, label: Revenue, synonyms: [sales, gmv] }
  - { key: aov, entity: orders, derived: revenue / orders,                  # arithmetic over other measures
      format: currency, label: Average order value, hint: Revenue divided by orders. }
  - { key: refund_rate, entity: orders, agg: avg, sql: "CASE WHEN status = 'refunded' THEN 1 ELSE 0 END",
      format: percent, label: Refund rate }
  - { key: p90_order, entity: orders, agg: p90, sql: total_cents / 100.0, format: currency,
      label: 90th percentile order value }
  - { key: customers, entity: customers, agg: count, label: Customers }
  - { key: units, entity: order_items, agg: sum, sql: qty, label: Units sold }
  - { key: item_revenue, entity: order_items, agg: sum, sql: qty * unit_cents / 100.0, format: currency,
      label: Line revenue,
      hint: Revenue at line level; use this to break revenue down by product category. }  # steers around the fan-out
```

The shop's pack stops there. Two optional sections carry what the keys can't say. They aren't in the example file;
this is how they would look on it:

```yaml
# ── Instructions: rules sent with every chat turn (up to 2,000 characters) ──
instructions: |
  "Sales" means revenue unless the person says units. Weeks start on Monday.
  Never compare a channel's refund rate across fewer than 30 orders.

# ── Examples: questions with the query someone checked (up to 12) ───────────
examples:
  - question: Revenue by product category
    query: { kind: breakdown, dimension: category, measure: item_revenue }
    note: Category is on products, below orders; revenue must be counted per line.
    wordings: [Sales per category, "Receita por categoria"]
```

## What each part becomes

A pack is read in two places: by the model, as a catalogue in its prompt, and by the compiler, as the source of every
identifier in the SQL.

```mermaid
flowchart LR
  file["pack.yaml"] --> load["load and check<br/>schema + cross-references"]
  load --> pack["Pack"]
  pack --> cat["catalogue<br/>keys, labels, hints, synonyms"]
  defs["definitions<br/>an admin's additions"] --> cat
  policy["policy<br/>keys hidden from this person"] --> cat
  cat --> prompt["the model's prompt"]
  pack --> resolve["resolve<br/>keys, join paths, fan-out"]
  resolve --> compile["compile<br/>tables, columns, fragments"]
  compile --> sql["SQL"]
```

| Part | The model sees | The compiler uses | Read more |
|---|---|---|---|
| `pack`, `version` | the pack's name | the pack id; boards record the version | [Versions](packs.md#versions) |
| entity `source` | nothing | the table in `FROM` | [Entities and joins](entities.md) |
| entity `grain` | yes, one line per entity | nothing | [Entities and their grain](entities.md#entities-and-their-grain) |
| entity `time` | that it has a time column | the column for windows, series and comparisons | [Entities and joins](entities.md) |
| `joins` | each join and its direction | the join path, and the fan-out refusal | [Fan-out](entities.md#fan-out) |
| `tenant`, `filter`, `where` on an entity | that it is tenant-scoped | a condition on every query over it | [Row scope and tenancy](../access/scope-and-tenancy.md) |
| dimension `key`, `label`, `type`, `grains` | yes | the key it binds | [Dimensions](dimensions.md) |
| dimension `sql` / `field` | nothing | the column or expression | [Fragments](../reference/pack.md#fragments) |
| `hint`, `synonyms` | yes | nothing | [Definitions](definitions.md) |
| measure `agg`, `sql`, `filter` | the key, label and format only | the aggregate | [Measures](measures.md) |
| measure `derived` | the key | arithmetic over other measures | [Measures](measures.md) |
| `instructions`, `examples` | yes, on every turn | nothing | [Pack file reference](../reference/pack.md#hierarchies-instructions-and-examples) |

The model never sees a table name, a column or a fragment. For the shop's pack, this is everything the model is
told about the data, word for word:

```text
ENTITIES (a measure is computed at its entity's grain; a dimension on another entity needs a many-to-one path):
- orders: one row per order; time column placed_at; joins → customers (many-to-one), → order_items (one-to-many)
- customers: one row per customer; time column signed_up_at
- products: one row per product; no time column
- order_items: one row per line on an order; no time column; joins → orders (many-to-one), → products (many-to-one)
DIMENSIONS (key (entity, type): label [synonyms] — hint):
- country (customers, string): Country [market, region] — ISO-3166 alpha-2 of the shipping address.
- segment (customers, enum): Customer segment
- status (orders, enum): Order status
- channel (orders, enum): Sales channel [source]
- category (products, string): Product category
- placed (orders, time, grains day/week/month/quarter): Order date
MEASURES (key (entity, format): label [synonyms] — hint):
- orders (orders, number): Orders
- revenue (orders, currency): Revenue [sales, gmv]
- aov (orders, currency): Average order value — Revenue divided by orders.
- refund_rate (orders, percent): Refund rate
- p90_order (orders, currency): 90th percentile order value
- customers (customers, number): Customers
- units (order_items, number): Units sold
- item_revenue (order_items, currency): Line revenue — Revenue at line level; use this to break revenue down by product category.
```

With more than 150 keys, the prompt lists keys and labels only, and the model looks the rest up with the
`list_metrics` tool.

## What is checked when it loads

A pack that breaks a rule doesn't load, and the error lists every problem at once:

- keys are unique across dimensions and measures, and every `entity:` names an entity that exists;
- every join's `on` names exactly its two entities;
- a measure has exactly one of `agg`, `derived` or `levels`, and a `derived` measure names only measures that exist;
- a dimension has exactly one of `field`, `sql` or `json`, and `grains` only on a time dimension;
- an example's query names only keys the pack has, and `lenspack serve` and `lenspack check` run each example and
  refuse to start on one that would be refused.

The full list is in [Rules checked at load](../reference/pack.md#rules-checked-at-load).

## Where a pack comes from

- **Written by hand** for a database you own: [Write a pack](../extending/write-a-pack.md), or the
  [tutorial](../getting-started/tutorial.md) end to end.
- **Built from Superset's datasets** when Lenspack runs inside Superset: each dataset becomes an entity, its saved
  metrics measures and its groupable columns dimensions. See
  [Datasets and dashboards](../hosts/superset/datasets-and-dashboards.md).
- **Compiled from another system's dashboard configuration**: [Importers](../extending/importers.md).

However it is made, a pack is reviewed like code before it is used: its fragments go into queries as written.

## In the code

| What | Where |
|---|---|
| The schema of a pack file (zod) | [`packages/kernel/pack/src/pack.ts`](../../packages/kernel/pack/src/pack.ts): `packSchema`, `entitySchema`, `dimensionSchema`, `measureSchema` |
| The checks at load | `checkPack` in the same file |
| Reading YAML or JSON | [`packages/kernel/pack/src/load.ts`](../../packages/kernel/pack/src/load.ts): `loadPack`, `parsePackText` |
| Pack to catalogue | [`packages/kernel/pack/src/catalogue.ts`](../../packages/kernel/pack/src/catalogue.ts): `catalogueFrom` |
| Admins' definitions merged in | [`packages/kernel/pack/src/definitions.ts`](../../packages/kernel/pack/src/definitions.ts): `applyOverlay` |
| Building a pack in code | [`packages/kernel/pack/src/build.ts`](../../packages/kernel/pack/src/build.ts): `packBuilder` |
| The catalogue as the model reads it | [`packages/hosts/serve/src/prompt.ts`](../../packages/hosts/serve/src/prompt.ts): `catalogueText` |
| Keys to a checked plan | [`packages/kernel/engine/src/resolve.ts`](../../packages/kernel/engine/src/resolve.ts): `resolve` |
| Keys hidden per person | [`packages/kernel/policy/src/index.ts`](../../packages/kernel/policy/src/index.ts): `decide` |

---

**Next:** [Sources](sources.md).

**Related:** [Packs](packs.md) · [Pack file reference](../reference/pack.md) · [Write a pack](../extending/write-a-pack.md) ·
[Letting a model query your database](../architecture/safe-querying.md)
