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
- **its row scope** (optional): filters every answer from it carries, for everyone;
- **its language** (optional): the language the chat starts in on its dashboards, and the language of new titles.

Superset's own rights still apply under every pack. Each person's dataset permissions, row-level security and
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
| `language` | optional: `{ default, board, titles }`, the pack's own language on its dashboards, over the deployment's. See [A language per pack](#a-language-per-pack) |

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

With `access:`, the rules decide, and the first match wins. Someone no rule matches doesn't get the pack: the
assistant's button is not on its dashboards for them, and its API answers as if the pack weren't there. A rule matches on:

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

## A language per pack

One Superset may serve packs read in different languages: a French pack and an English pack, say. Superset often has
no language menu, so most people never pick a language, and they would all get the deployment's default. A pack can
set its own:

```yaml
language: { default: fr, board: fr, offer: [en, fr, pt] }   # the whole deployment

packs:
  - name: bednets
    datasets: [12, 13]
    dashboards: [25, 26]          # French, like the deployment

  - name: doses
    datasets: [20]
    dashboards: [31]
    language: { default: en, board: en }
```

| key | what it does on the pack's dashboards |
|---|---|
| `default` | the language the chat panel starts in: `auto` or a language |
| `board` | the language new board and widget titles are written in |
| `titles` | `board` (titles in the board's language) or `speaker` (titles in the reply's language) |

Each key the pack leaves out is the deployment's.

- **Which language the panel starts in**, first that applies: the person's own pick in the panel's menu, then
  Superset's language when one was chosen there, then the pack's `default`, then the deployment's `language.default`.
  Away from a pack's dashboards, the deployment's applies.
- **Only offered languages.** The deployment's `language.offer` (or `LENSPACK_LANGUAGES`) is the list for every pack.
  A pack's `default` (unless `auto`) and `board` must be in it. Otherwise the server doesn't start, and says which
  pack and what is offered. A pack can't offer languages of its own.
- **When an admin narrows the offer while the server runs** (`PUT …/settings/language` with `offer`) so that a pack's
  language is no longer offered, that pack's dashboards use the deployment's language instead. Nothing breaks.
  `GET …/settings` says so in the pack's `warnings`, and under `language.packs`, with what applies now. Offered again,
  the pack's own language is back.
- An admin's change to the deployment's default or board language applies to packs that don't set their own; a pack's
  own value still wins on its dashboards.
- **Not shared.** `language` is not words: a template can't set it, and a pack never takes it from the template or pack
  it `extends`. Set it on each pack that needs it.

The chat panel learns its pack's language from the Lenspack server (`/_superset/info?board=…`), so upgrading needs the
server only: the Superset plugin is unchanged.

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
- Only words are shared. Each pack keeps its own datasets, dashboards, scope, access rules and language.
- The words name columns and datasets by name, so the packs' datasets need the same column names. A measure in a
  template should name its dataset by entity key (the table's name, or one set in `entities`), not by id.
- A name that is neither a template nor a pack, a loop, or a name used for both stops the start.

Words changed while the server runs (see [Changing the pack while it runs](pack-runtime.md)) are kept per pack. A change
to one pack is not passed to the packs that extend it.

## What is per pack, and what is for the whole deployment

| per pack | for the whole deployment |
|---|---|
| datasets, dashboards, row scope, words (instructions, labels, hints, measures, examples), access rules, words changed while running, the starting language and the title language (`language.default`, `language.board`, `language.titles`) | budget, the languages offered (`language.offer`) and the default language away from a pack's dashboards, switches, question limits, query safety, tabs, edit rights, the panel, admin access, audit, telemetry |

Superset's dataset permissions, row-level security and dashboard rights apply to every pack.

## Changing a pack while it runs

The settings routes that change a pack (`…/settings/pack`, see [Changing the pack while it
runs](pack-runtime.md#the-api)) take `?pack=<name>`; without it they change the first pack. Each pack keeps its own
versions, in `pack-layer.<name>.json` in the state folder. `GET …/settings` lists every pack under `packs`: its
dashboards, datasets, row scope, access rules, language and warnings. Narrowing the deployment's datasets (`settings/boundary`)
checks every pack first and changes none if one can't be built.

## Usage and audit

Usage records name the pack a question went to, and so do the audit lines of changes made through it.

---

**Related:** [Datasets and dashboards](datasets-and-dashboards.md) · [Pack access rules](../../access/pack-rules.md) ·
[Access inside Superset](../../access/superset.md) · [Row scope and tenancy](../../access/scope-and-tenancy.md)
