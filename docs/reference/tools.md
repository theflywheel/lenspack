# The model's tools

This page lists every tool the chat model can call, what each does, and when it is offered. It is for anyone reviewing
what the model can do, or adding a tool. The tools are the model's only way to reach data or change a board: it has no
other access.

Each tool takes arguments checked against a schema ([zod](https://zod.dev)) before it runs. A tool that refuses,
or fails, answers with the reason instead of ending the turn, so the model can try again or explain.

## Which tools a turn gets

Not every turn gets every tool. The host builds the list for each turn, from the person's rights and the deployment's
switches:

```mermaid
flowchart LR
  always["Always<br/>read the pack, query,<br/>read the board"] --> list["The turn's tools"]
  edit["May edit this board?<br/>edit tools work,<br/>else they refuse with the reason"] --> list
  tabs["Tab rules from the host<br/>tab tools"] --> list
  personal["personalDashboards<br/>own dashboards and layouts"] --> list
  clarify["clarify switch<br/>clarify"] --> list
  sql["run_sql, off by default<br/>never in Superset or serve"] --> list
```

## Reading data

Always offered. In [`packages/kernel/agent/src/tools.ts`](../../packages/kernel/agent/src/tools.ts).

| Tool | What it does |
|---|---|
| `list_metrics` | the measures, dimensions and entities this person may use, with labels and hints; can be narrowed by a word |
| `list_values` | a dimension's most common values, with row counts |
| `query` | runs one [query](query.md) through every guard and returns the rows; the same call checks a widget before it is added |
| `explain` | compiles a query without running it: the native query, the entities and the scope; used to understand a refusal |
| `propose_measure` | drafts a new measure for a person to review; it is not added to the pack and can't be queried until someone adds it to the pack file |

The model never sees SQL it could edit. `query` and `explain` show the compiled query only to people allowed to see
it.

## Reading and changing the board

Offered on every board. When the person may only view, the edit tools stay in the list but refuse with the reason, and
the model is told so from the start of the turn. In [`tools.ts`](../../packages/kernel/agent/src/tools.ts).

| Tool | What it does |
|---|---|
| `get_board` | what is on the board: widgets, their ids, rows and tabs |
| `add_widget` | adds a KPI, chart, table, map or note, with its query and a placement in words |
| `update_widget` | changes a widget in place: only the fields given, such as its query, kind or title |
| `move_widget` | moves a widget (`top`, `bottom`, `after:<id>`, `below:<id>`, or onto another tab) |
| `resize_widget` | makes a widget wider, narrower, taller or shorter |
| `remove_widget` | takes a widget off the board |
| `add_filter`, `update_filter`, `remove_filter` | the board's filters |
| `rename_board` | the board's title |
| `set_layout_mode` | `compact` or `comfortable` spacing, and whether each row fills the width |
| `list_versions` | the board's versions, newest first, with who made each and what changed |
| `restore_version` | puts an earlier version back, as a new version |

Each edit tool becomes one or more [edit operations](board.md#edit-operations). How they are checked, reviewed and
undone is in [Letting a model change a dashboard](../architecture/safe-editing.md).

## Tabs

Offered when the host has tabs (Superset). In [`packages/kernel/agent/src/tabs.ts`](../../packages/kernel/agent/src/tabs.ts).

| Tool | What it does |
|---|---|
| `add_tab` | makes a new tab; offered only when the person may make tabs (`chatTabs` or the playground) |
| `rename_tab` | renames a tab |
| `remove_tab` | deletes a tab and everything on it |

Every tab change is checked against the deployment's [tab rules](../features/tabs.md): protected tabs, tabs per person
and per dashboard, and widgets per tab.

## The person's own dashboards

Offered when `personalDashboards` is on. In [`packages/kernel/agent/src/personal.ts`](../../packages/kernel/agent/src/personal.ts).

| Tool | What it does |
|---|---|
| `list_my_dashboards` | the person's own dashboards and saved layouts |
| `create_dashboard` | a new, empty dashboard that belongs to them |
| `copy_dashboard` | their own copy of this dashboard, to change freely |
| `delete_dashboard` | deletes one of their own dashboards |
| `save_layout`, `apply_layout`, `rename_layout`, `delete_layout` | named layouts they can put on a dashboard they control |

See [Personal dashboards](../features/personal-dashboards.md).

## Asking which reading

Offered when the `clarify` switch is on (the default) and the deployment keeps definitions. In
[`packages/kernel/agent/src/clarify.ts`](../../packages/kernel/agent/src/clarify.ts).

| Tool | What it does |
|---|---|
| `clarify` | logs a question with more than one fair reading, and either asks the person which they mean (the readings become buttons) or says which one it used |

See [Open questions](../features/open-questions.md).

## Raw SQL

| Tool | What it does |
|---|---|
| `run_sql` | one read-only `SELECT`, capped and timed, for a question the pack can't express; the result can never become a widget |

Off by default, and never offered in Superset or the standalone server. A library caller can turn it on. It refuses
to start on a pack with tenants or row scope, unless the database role already limits the rows. See
[`run_sql`](../architecture/safety.md#run_sql).

## The MCP server

The [MCP server](../hosts/mcp.md) offers the same tools to an outside AI assistant, built by the same function
(`boardTools`), so the same checks apply.

## Adding a tool

A tool is a `defineTool({ name, description, inputSchema, execute })` call in the agent package. The description is what the
model reads, so it says when to use the tool and what it must not do. A tool that reaches data goes through the engine
(`checkedQuery`), never straight to a source. See [Write a host](../extending/write-a-host.md) for how a host passes
tools to a turn.

---

**Next:** [Stream parts](stream-parts.md).

**Related:** [The life of a turn](../architecture/life-of-a-turn.md) · [Letting a model query your database](../architecture/safe-querying.md) ·
[Letting a model change a dashboard](../architecture/safe-editing.md) · [Board format](board.md)
