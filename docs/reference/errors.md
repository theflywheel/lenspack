# Refusal codes

This page lists every code a query can be refused with, what it means and what to do. It is for developers reading
refusals in API answers, and for pack authors working out why a question was turned down.

A refusal is not a failure. It is the compiler saying a query cannot be answered correctly from this pack, on this
source, for this person, before anything reaches the database. Every refusal (`ResolveError` in `@lenspack/engine`)
carries:

- `code`: one of the codes below;
- a message in plain words, which the model reads and usually acts on;
- `key`: the key it is about, when there is one;
- `nearest`: the nearest key that would work, when there is one ("did you mean `country`?").

## How the suggested key is chosen

`nearest` is chosen in one of two ways, depending on the refusal:

- **A key that doesn't exist** (`UNKNOWN_*`): the pack key with the closest spelling, by edit distance, ignoring case
  (`nearest()` in [`packages/kernel/core/src/check.ts`](../../packages/kernel/core/src/check.ts)). `revenu` suggests
  `revenue`. When more than about half the word would have to change, there is no suggestion: a far-off guess misleads.
- **A real key that would count rows twice** (`FANOUT_REFUSED`): spelling doesn't matter. The suggestion is a measure
  on a table the join crosses, and the message also lists dimensions on the measure's own table
  ([`packages/kernel/engine/src/resolve.ts`](../../packages/kernel/engine/src/resolve.ts)). Revenue by category
  suggests `item_revenue`.

A suggestion only ever names a key the person may see, so a refusal never reveals a hidden key.

Values are different: a filter value the data doesn't have is not a refusal. The query answers with no rows, and the
value the data has is suggested by spelling and by sound, from the values the person may list. See
[Finding a value by name](tools.md#finding-a-value-by-name).

## Every code

| code | means | what to do |
|---|---|---|
| `UNKNOWN_MEASURE` | the measure is not in the pack | use `nearest`, or add the measure to the pack |
| `UNKNOWN_DIMENSION` | the dimension is not in the pack | use `nearest`, or add it |
| `UNKNOWN_ENTITY` | a rows or points query names an entity the pack does not have | use `nearest` |
| `NO_JOIN_PATH` | no declared join reaches the dimension's entity from the measure's | declare the join, if one is real |
| `FANOUT_REFUSED` | the only path crosses a `one_to_many` join, so grouping would count rows more than once | use a measure on the far entity, or a dimension on the measure's own entity; the message names both. See [Entities and joins](../concepts/entities.md#fan-out) |
| `NEEDS_JOIN` | the source cannot join (a search index) and the dimension lives on another entity | use a dimension on the measure's entity (the message lists them), or give the dimension an `also` entry on it |
| `TENANT_REQUIRED` | the entity declares a tenant and the query has none | the host must supply the tenant. See [Scope and tenancy](../access/scope-and-tenancy.md) |
| `NO_TIME` | a series or a comparison over an entity with no `time` | give the entity a `time`, or ask a breakdown or value |
| `NEEDS_TIME_RANGE` | a previous-period comparison without a time range | add `time`, such as `{ last: "30d" }` |
| `WRONG_ENTITY` | a key belongs to another entity than the query's root (a rows column, a point's size) | use a key on that entity |
| `TIME_DIMENSION` | a breakdown by a time dimension | use a series |
| `OUT_OF_SCOPE` | the person's view is limited by a dimension this entity cannot be narrowed by, so its rows cannot be shown safely | nothing on the query side; see [Scope and tenancy](../access/scope-and-tenancy.md) |
| `NOT_PERMITTED` | the pack's access rules hide this key from the person | see [Pack access rules](../access/pack-rules.md) |
| `ACCESS_HIDDEN` | the host keeps this key from the person (their Superset access), with the reason in words, so it is not mistaken for "not in the pack" | give access in the host. See [Access inside Superset](../access/superset.md) |
| `UNAVAILABLE` | the source can't answer this key right now: what it reads is not collected or not set up (for example a telemetry field switched off). The refusal carries the host's `notice`, words and an optional link, which a board shows in place of the widget's figure | what the notice says, such as switching the field on |
| `TOO_HEAVY` | the query is past one of the deployment's query limits: grouping by a column with a value per record, a series with too many points, too long a time range, too many groups or rows, or too many queries in one question. The message says what to ask instead | ask for a coarser level or grain, a shorter range, fewer rows; see [Query safety](../operating/query-safety.md) |
| `NOT_SUPPORTED` | what the source cannot compute: a percentile on MySQL or SQLite, a two-stage `per` measure on Elasticsearch, a zoned series on SQLite or MySQL, a fragment with no entry for this database, `compare` on a cross-entity ratio, a filter that cannot narrow every operand | use another measure or shape, or a source that can. See [SQL databases](../sources/sql.md#capability-matrix) |

`GET /api/<pack>/explain?q=…` also answers `{ ok: false, code: "INVALID" }` for a query that is not well formed (a
missing field, a wrong type), before any of the checks above.

## When the data source fails

A refusal comes before the database. A source can also fail while it answers. The message never names the
deployment's hosts, ports or addresses:

- **Unreachable:** "The data source is unreachable (connection refused). The data could not be read; try again
  shortly." The reason is one of: connection refused, host not found, no connection, connection dropped, sign-in
  refused, or Superset is unavailable.
- **Too slow:** "The data source did not answer in time (timed out)."
- **Anything else:** the source's own words, with addresses taken out.

The raw error goes to the server log.

On Superset, a read that could not reach Superset for a moment (no connection, or a 502, 503 or 504) is sent once
more after half a second, before anyone is told. A timeout, a refused sign-in and Superset's own errors are not sent
again: asking again would not help. This is the only automatic retry for a query, so a query is never sent more than
twice.

## What the model reads and what the person reads

The model reads the full message, in English, because it needs the details to try again. The message is kept word
for word in the turn's audit line (`refusals`). The person sees a short line in their own language instead.

Each failed tool result carries `errorKind`, so a chat panel can pick that line:

| `errorKind` | means | the panel shows (English) |
|---|---|---|
| `refused` | the question can't be answered as asked (any code above) | This can't be done as asked; trying another way. |
| `compute` | one of the [compute rules](../features/compute.md) refused it | This calculation can't be done in one query; doing it in several. |
| `unreachable` | the source could not be reached | The data source didn't answer; trying again… |
| `timeout` | the source took too long | The data source took too long to answer. |
| `failed` | the source answered with an error | The data source returned an error. |

The Superset chat panel has these lines in English, French, Hindi and Portuguese, and uses the panel's language (see
[Languages](../features/languages.md)). A failed step with no `errorKind` (an edit the board refused) shows the
`refused` line.

When every try in a turn failed and the model wrote nothing, the server ends the reply with one short line in the
person's language. It says to ask another way, or, when the source failed, to try again in a moment. The language is
the one the person picked, else the language of their question, else the panel's, else the board's.

---

**Next:** [Packages](packages.md).

**Related:** [The life of a query](../architecture/life-of-a-query.md) · [Query format](query.md) ·
[Troubleshooting](../operating/troubleshooting.md)
