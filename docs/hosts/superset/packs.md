# Several packs

This page explains how one Lenspack server in Superset serves several packs, each about its own subject, with its own
datasets, dashboards and people. It is for Superset admins setting one up. A deployment with one pack needs nothing
from this page: its `superset.yaml` keeps working as it is.

## What a pack is

A pack is the unit Lenspack answers from. Each one has:

- **its words**: instructions, labels, hints, measures and example questions (its `overlay`);
- **its data**: the Superset datasets it reads;
- **its dashboards**: the dashboards where people ask it questions;
- **its people** (optional): access rules that say who may use it and what of it they see;
- **its row scope** (optional): filters every answer from it carries, for everyone.

Superset's own rights still apply under every pack: each person's dataset permissions, row-level security and
dashboard rights narrow what they see, as on a deployment with one pack (see
[Access inside Superset](../../access/superset.md)). A pack's rules and scope can only narrow further.

## Setting it up

List the packs under `packs:` in `superset.yaml`:

```yaml
packs:
  - name: bednets
    datasets: [12, 13]
    dashboards: [25, 26]
    overlay:
      instructions: Answer about bednet distribution.
      examples:
        - { question: Nets handed out this week, query: { kind: value, measure: nets_given } }

  - name: doses
    datasets: [20]
    dashboards: [31]
    overlay:
      instructions: Answer about drug administration.
    access:
      - match: { role: [Health, Admin] }
```

| key | what it is |
|---|---|
| `name` | the pack's name: lowercase letters, digits and `_`, starting with a letter. It is the pack's name in the API (`/api/<name>/…`) |
| `datasets` | the Superset datasets the pack reads, by id or table name |
| `dashboards` | the dashboards the pack answers on, by id. Every pack lists at least one |
| `overlay` | the pack's words, as in [Datasets and dashboards](datasets-and-dashboards.md#the-overlay). Leave out `pack` (the name is the pack's name) and `panel` (set it once at the top level) |
| `extends` | optional: a template or another pack whose words this pack takes. See [Packs that share their words](#packs-that-share-their-words) |
| `scope` | optional: the pack's row scope, as in [Row scope and tenancy](../../access/scope-and-tenancy.md#pinning-every-answer-in-superset) |
| `access` | optional: who may use the pack, in the shared format of [Pack access rules](../../access/pack-rules.md), matching Superset roles and users |

With `packs:`, the top-level `datasets`, `scope` and `dashboards` belong to each pack instead, so they and
`LENSPACK_DASHBOARDS` can't be set. The assistant is on the dashboards the packs list (`dashboardScope: listed`), and
on people's own copies of them.

## The dashboard picks the pack

A dashboard belongs to at most one pack. A question asked on a dashboard goes to that dashboard's pack, with its words,
its data, its rules and its scope. A copy someone makes of a dashboard, or a dashboard of their own made from one,
belongs to the same pack. Making a dashboard of one's own from nowhere is refused: open one of the pack's dashboards
first.

A request that isn't about a dashboard (the list of what someone may ask) shows only the packs that person may use.

## Who may use a pack

Without `access:`, everyone Superset lets use the assistant may use the pack. Superset's rights decide what each person
sees in it.

With `access:`, the rules decide, first match wins, and someone no rule matches doesn't get the pack: the assistant's
button is not on its dashboards for them, and its API answers as if the pack weren't there. A rule matches on:

- `role`: a Superset role, or a list of them (any one); `*` for everyone;
- `user`: a Superset user name or `id:<n>`, or a list.

A rule may also hide keys (`hide`, `only`) and add row filters (`scope`); a filter value may be `"{user}"`, the user
name. Superset doesn't give Lenspack identity attributes yet, so a rule that matches an attribute, or fills a filter
from one, stops the start.

```yaml
    access:
      - match: { role: Admin }
      - match: { role: Field }
        hide: [cost_total]
        scope: [{ dimension: entered_by, op: eq, value: "{user}" }]
```

## Packs that share their words

When many packs are alike in all but their data and their people (one per area, say, each over its own tables with the
same columns), write their words once. Put them in a template and let each pack extend it:

```yaml
templates:
  campaign:
    instructions: Answer about the spring campaign.
    labels: { nets_given: Nets handed out }
    examples:
      - { question: Nets handed out this week, query: { kind: value, measure: nets_given } }

packs:
  - { name: region_a, extends: campaign, datasets: [41], dashboards: [51], access: [{ match: { role: RegionA } }] }
  - { name: region_b, extends: campaign, datasets: [42], dashboards: [52], access: [{ match: { role: RegionB } }] }
```

- A template is an overlay with a name, and any overlay part but `pack` and `panel`. `extends` may also name another
  pack, whose own words are then taken, through any chain.
- The pack's own words win. A part it sets replaces the template's, except `labels`, `hints`, `entities`,
  `hierarchies` and `geo`, merged entry by entry, and `exclude`, which adds up.
- Only words are shared. Each pack keeps its own datasets, dashboards, scope and access rules.
- The words name columns and datasets by name, so the packs' datasets need the same column names. A measure in a
  template should name its dataset by entity key (the table's name, or one set in `entities`), not by id.
- A name that is neither a template nor a pack, a loop, or a name used for both stops the start.

Words changed while the server runs (see [Changing the pack while it runs](pack-runtime.md)) are kept per pack: a change
to one pack is not passed to the packs that extend it.

## What is per pack, and what is for the whole deployment

| per pack | for the whole deployment |
|---|---|
| datasets, dashboards, row scope, words (instructions, labels, hints, measures, examples), access rules, words changed while running | budget, languages, switches, question limits, query safety, tabs, edit rights, the panel, admin access, audit, telemetry |

Superset's dataset permissions, row-level security and dashboard rights apply to every pack.

## Changing a pack while it runs

The settings routes that change a pack (`…/settings/pack`, see [Changing the pack while it
runs](pack-runtime.md#the-api)) take `?pack=<name>`; without it they change the first pack. Each pack keeps its own
versions, in `pack-layer.<name>.json` in the state folder. `GET …/settings` lists every pack under `packs`: its
dashboards, datasets, row scope, access rules and warnings. Narrowing the deployment's datasets (`settings/boundary`)
checks every pack first and changes none if one can't be built.

## Usage and audit

Usage records name the pack a question went to, and so do the audit lines of changes made through it.

---

**Related:** [Datasets and dashboards](datasets-and-dashboards.md) · [Pack access rules](../../access/pack-rules.md) ·
[Access inside Superset](../../access/superset.md) · [Row scope and tenancy](../../access/scope-and-tenancy.md)
