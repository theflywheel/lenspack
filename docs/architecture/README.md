# Architecture overview

This page shows how Lenspack's code is laid out and the one rule that holds it together. It is for developers who
will read, extend or review the code, and for anyone who wants to know where a behaviour lives.

## Three layers

A pack becomes a catalogue the model reads. The model names keys from it, as edits to a board or as queries. The
compiler turns those into a checked query for the source:

```mermaid
flowchart LR
  pack["pack.yaml<br/>reviewed by people"] --> cat["catalogue<br/>keys the model may name"]
  cat --> model["the model names keys"]
  model --> edits["edits"] --> board["board<br/>(JSON)"]
  model --> q["queries"]
  board --> comp
  q --> comp["compiler<br/>resolve → plan → print"]
  pack --> comp
  comp --> src["Postgres · ClickHouse · DuckDB · SQLite · MySQL<br/>Elasticsearch · Superset"]
```

In code, that is three layers:

```mermaid
flowchart TB
  subgraph hosts["hosts: who is asking, where boards live, the UI, the running turn"]
    direction LR
    superset["superset"] ~~~ serve["serve"] ~~~ react["react"] ~~~ mcp["mcp"]
  end
  subgraph kernel["kernel: the rules for boards, packs, queries, tools and access"]
    direction LR
    core["core"] ~~~ packk["pack"] ~~~ engine["engine"] ~~~ agent["agent"] ~~~ policy["policy"]
  end
  subgraph sources["sources: talk to one kind of system"]
    direction LR
    sql["sql<br/>Postgres, ClickHouse, DuckDB, SQLite, MySQL"] ~~~ es["elasticsearch"]
  end
  hosts -- "identity, store, UI" --> kernel
  kernel -- "tools, answers" --> hosts
  kernel -- "a checked plan" --> sources
  sources -- "rows" --> kernel
```

**The rule:** the kernel never reaches a database or a model provider by itself, and never decides who someone
is. Sources plug in below it; hosts plug in above it. So the same rules apply whichever database holds the data and
whichever app the person is using.

For the same picture told as a story (what stops a model from reading, writing or inventing what it shouldn't),
read [Letting a model query your database](safe-querying.md). For how the chat changes a dashboard, read
[Letting a model change a dashboard](safe-editing.md).

## How the code is laid out

The npm packages (`@lenspack/<name>`) sit in four folders under `packages/`, by the job they do:

| folder | packages | what they do |
|---|---|---|
| `packages/kernel/` | `core`, `pack`, `engine`, `agent`, `policy` | What every deployment uses. See [The kernel](kernel.md). |
| `packages/sources/` | `sql`, `elasticsearch` | Where data comes from. See [Sources](../sources/README.md). |
| `packages/packs/` | `dss`, `ccrs` | Ready-made packs and boards, compiled from another system's configuration. See [Importers](../extending/importers.md). |
| `packages/hosts/` | `serve`, `superset`, `react`, `mcp` | The apps and integrations that run Lenspack. See [Hosts](../hosts/README.md). |

What each package holds and what it depends on is in [Packages](../reference/packages.md).

## Where to read next

- [Letting a model query your database](safe-querying.md): the whole query side in one page, with every guard.
- [Letting a model change a dashboard](safe-editing.md): the edit side in one page, with every guard.
- [The kernel](kernel.md): what each of the five kernel packages owns.
- [The life of a query](life-of-a-query.md): how a query becomes rows, and every check on the way.
- [The life of a turn](life-of-a-turn.md): how a chat message becomes a reply.
- [Stores, and running several copies](stores.md): where state is kept, today and planned.
- [How a host plugs in](hosts.md): the contract between a host and the kernel.
- [Why the model cannot break things](safety.md): the safety model.
- [Claims the build checks](claims.md): what the test suite holds true on every build.

---

**Next:** [Letting a model query your database](safe-querying.md).

**Related:** [Concepts](../concepts/README.md) · [Packages](../reference/packages.md)
