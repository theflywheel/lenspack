# Letting a model change a dashboard

This page explains how Lenspack lets a model change a dashboard without breaking it, changing what it shouldn't, or
leaving a change nobody can undo. It is the companion to [Letting a model query your database](safe-querying.md),
and the page to start from if you need to explain or review dashboard edits. Each section links to the detail.

## The idea

**A dashboard is a document, and the model changes it only through a small set of checked operations.** It never
writes the dashboard file and never places anything by coordinates. It never saves a change on its own either. Each
change is staged, checked by a reviewer, and kept as a version that can be undone.

```mermaid
flowchart LR
  ask["Request<br/>'add a revenue KPI at the top'"] --> model["Model"]
  model --> ops["Edit operations<br/>10 kinds, keys only"]
  ops --> check{"Checks<br/>schema, pack keys,<br/>the widget's query,<br/>who may edit, tab rules"}
  check -- "refused, with a key that would work" --> model
  check -- ok --> staged["Staged copy<br/>of the board"]
  staged --> review{"Reviewer<br/>does it match the request?<br/>would it mislead?"}
  review -- "material finding" --> fix["One fix round"]
  fix --> review
  review -- "still wrong" --> drop["Nothing saved<br/>reply says so"]
  review -- ok --> save["Saved as a version<br/>undo any time"]
  save --> host["Host<br/>Superset dashboard, or the board store"]
```

## The guards

| # | Guard | What it stops | Where it lives | Read more |
|---|---|---|---|---|
| 1 | **A board is data** | code, links, markup or colours in a dashboard | [`core/src/schema.ts`](../../packages/kernel/core/src/schema.ts) | [What a board can never contain](../concepts/boards.md#what-a-board-can-never-contain) |
| 2 | **Ten edit operations** | replacing or emptying a whole board | [`core/src/ops.ts`](../../packages/kernel/core/src/ops.ts) (`applyOps`) | [Edit operations](../reference/board.md#edit-operations) |
| 3 | **Every key and query checked** | a widget naming a key that doesn't exist, or a query that would be refused | [`engine/src/run.ts`](../../packages/kernel/engine/src/run.ts) (`checkOps`) | [Changed only by edit operations](../concepts/boards.md#changed-only-by-edit-operations) |
| 4 | **Placement is intent** | overlapping widgets, broken grids | [`core/src/layout.ts`](../../packages/kernel/core/src/layout.ts) (`pack`) | [Placement is intent](../concepts/boards.md#placement-is-intent) |
| 5 | **Who may edit** | changes by someone who may only view, or on dashboards kept as they are | [`policy/src/index.ts`](../../packages/kernel/policy/src/index.ts) (`boardRights`) | [Who may edit](../features/dashboard-edits.md#who-may-edit) |
| 6 | **Staging and the reviewer** | a change that doesn't match the request, or would mislead | [`core/src/store.ts`](../../packages/kernel/core/src/store.ts) (`stagedStore`), [`serve/src/review.ts`](../../packages/hosts/serve/src/review.ts) | [The reviewer](../features/dashboard-edits.md#the-reviewer) |
| 7 | **One change at a time** | two edits to one board racing each other | [`agent/src/gate.ts`](../../packages/kernel/agent/src/gate.ts) (`TurnGate`) | [Two changes at once](../features/dashboard-edits.md#two-changes-at-once) |
| 8 | **Versions and undo** | a change nobody can take back | [`core/src/store.ts`](../../packages/kernel/core/src/store.ts) | [Versions and undo](../features/dashboard-edits.md#versions-and-undo) |

### 1. A board is data

A board is a JSON document: a title, filters, and widgets, each holding one query and a place on a grid. It can't
hold URLs, HTML, colours or coordinates. A note's formatting is drawn as page elements, never as HTML from the text.
So there is nothing in a board a model could use to inject code or a link.

See [Boards and widgets](../concepts/boards.md) and [Board format](../reference/board.md).

### 2. Ten edit operations

The model changes a board only through ten operations: add, update, remove, move or resize a widget; set the title;
add, update or remove a filter; set the layout mode. A batch is applied whole or not at all. No operation replaces
the whole board, so no sequence of valid operations can empty it by accident.

```json
{ "op": "add_widget", "id": "revenue_30d",
  "widget": { "kind": "kpi", "title": "Revenue, last 30 days",
    "query": { "kind": "value", "measure": "revenue", "compare": "previous_period", "time": { "last": "30d" } } },
  "placement": { "place": "top", "width": "quarter" } }
```

### 3. Every key and query checked

Each operation is checked against the catalogue before it is queued. A widget's query goes through the same
[resolve](life-of-a-query.md) as any question, so a chart that would count rows twice, or name a hidden key, is refused
before it reaches the board. A refusal names the operation that failed and, where one exists, a key that would work.
The model usually fixes it in the same turn.

### 4. Placement is intent

The model says where in words: `top`, `bottom`, `after:<id>` or `below:<id>`, with a width (`full`, `half`, `third`,
`quarter`) and a height. The server packs the grid. An overlap can't be written down, and rows stay tidy.

### 5. Who may edit

The host decides who may edit (inside Superset, whoever Superset lets edit that dashboard). Lenspack can narrow it:

- the `boardEdits` switch turns edits off for everyone, so the chat only answers;
- `editScope: own` limits edits to the person's own copies, so shared dashboards stay as they are;
- protected tabs are never changed through the chat.

A person who may only view can still ask questions. The edit tools refuse, and the model is told from the start that
it can't change this dashboard.

See [What Lenspack enforces inside Superset](../hosts/superset/controls.md#what-the-chat-may-change).

### 6. Staging and the reviewer

With the reviewer on (the default), a turn's edits go to a staged copy. Nothing is saved yet. A second model call, the
reviewer, compares the change with the request and the board before it, and marks each finding:

- **material**: the board would mislead (wrong numbers, a title that claims what the query doesn't do, the wrong
  widget changed). It gets one fix round, then a second check. If it is still wrong, nothing from the turn is saved.
- **minor**: saved, and mentioned in one sentence.

The reply waits for the review, so it never says "I added the chart" and then "I removed the chart I added".

### 7 and 8. One change at a time, and undo

A second change to the same board waits for the first, then starts from the board the first left. Every accepted
change becomes a version, with who made it and what it did in words. Restoring an earlier version is itself a new
version, so nothing is lost. The model can list and restore versions too ("undo the last two changes").

## Inside Superset

When Lenspack runs inside Superset, the dashboard is the board:

- **Reading.** Charts become widgets, markdown blocks become notes, and the layout becomes the grid. A chart Lenspack
  can't express exactly (a custom SQL filter, a complex metric) is kept as Superset's: the model can move, resize or
  remove it, but not rewrite it.
- **Saving.** Every change is sent to Superset before it counts, and a change Superset refuses is undone. Only what
  changed is sent: the charts, then the layout, title and filters. Before each save, Lenspack checks that Superset can
  still draw the whole dashboard and that every protected tab is as Superset has it now.
- **Notes.** A note Lenspack writes is made plain before it is saved, because Superset draws links in markdown.
- **Tabs.** Each tab is its own grid. The model can move a chart within its tab or onto another tab, and make tabs
  when `chatTabs` is on. Dashboards with columns still refuse moves.
- **Undo.** Lenspack's version history is the undo Superset lacks. Today it is kept in memory.

See [Dashboards are boards](../hosts/superset/datasets-and-dashboards.md#dashboards-are-boards) and
[Tabs on dashboards](../features/tabs.md).

## What this design does not catch

- **Edits made in Superset's own edit mode** follow Superset's rules, not these. Protected tabs bind the chat only.
- **Changes nobody asked for**, such as a neighbouring tile resized while making room. The reviewer catches most; the
  evals score the rest as partial. See [Failure modes](../evals/failure-modes.md#model).
- **Taste.** A valid board can still be a poor one. The reviewer checks that a change matches the request, not that
  the layout is good.

## In the code

| What | Where |
|---|---|
| The board and the ten operations | [`packages/kernel/core/src/schema.ts`](../../packages/kernel/core/src/schema.ts), [`ops.ts`](../../packages/kernel/core/src/ops.ts) |
| Packing the grid | [`packages/kernel/core/src/layout.ts`](../../packages/kernel/core/src/layout.ts), [`tabs.ts`](../../packages/kernel/core/src/tabs.ts) |
| Checking a widget's query | [`packages/kernel/engine/src/run.ts`](../../packages/kernel/engine/src/run.ts) (`checkOps`) |
| The edit tools the model calls | [`packages/kernel/agent/src/tools.ts`](../../packages/kernel/agent/src/tools.ts) (`boardTools`); every tool listed in [The model's tools](../reference/tools.md) |
| Staged copy, versions, restore | [`packages/kernel/core/src/store.ts`](../../packages/kernel/core/src/store.ts) |
| The reviewer and the fix round | [`packages/hosts/serve/src/review.ts`](../../packages/hosts/serve/src/review.ts) |
| Who may edit, tab rules | [`packages/kernel/policy/src/index.ts`](../../packages/kernel/policy/src/index.ts), [`tabs.ts`](../../packages/kernel/policy/src/tabs.ts) |
| Reading and saving Superset dashboards | [`packages/hosts/superset/src/dashboard.ts`](../../packages/hosts/superset/src/dashboard.ts), [`layout.ts`](../../packages/hosts/superset/src/layout.ts), [`note.ts`](../../packages/hosts/superset/src/note.ts), [`store.ts`](../../packages/hosts/superset/src/store.ts) (`supersetBoards`) |

---

**Next:** [The kernel](kernel.md).

**Related:** [Letting a model query your database](safe-querying.md) · [Dashboard edits](../features/dashboard-edits.md) ·
[Boards and widgets](../concepts/boards.md) · [The life of a turn](life-of-a-turn.md)
