# Pack access rules

This page covers the rules a deployment writes in `lenspack.yaml` to decide who may open each pack, which of its keys
they may use, and which rows. A rule can match a user, a role or an identity attribute. It is for operators of the
standalone server, and for Superset deployments with [several packs](../hosts/superset/packs.md#who-may-use-a-pack).
There the same rules match Superset roles and users (`access:` in `superset.yaml`), on top of Superset's own access
(see [Access inside Superset](superset.md)).

## Writing rules

Each pack in `lenspack.yaml` may carry `access:` rules. Rules are tried in order, and the first that matches the caller
decides. A caller no rule matches does not see the pack at all (404, as if absent). A pack without rules is open to
everyone signed in.

```yaml
packs:
  - pack: ./commerce.pack.yaml
    source: warehouse
    access:
      - match: { role: staff }                          # everything
      - match: { role: partner }
        hide: [segment, p90_order]                      # every other key
        scope: [{ dimension: country, op: eq, value: PT }]
      - match: { user: [auditor-1, auditor-2] }
        only: [country, placed, orders]                 # these keys and no others
      - match: { attribute: region }                    # anyone whose sign-in gives a region
        scope: [{ dimension: region, op: eq, value: "{attribute:region}" }]
```

`match` says who a rule is for. Every part it names must hold:

| part | matches | example |
|---|---|---|
| `role` | a role or group the caller has; a list matches any one of them; `"*"` is everyone signed in | `role: [staff, leads]` |
| `user` | the caller's user name, or `id:<n>` for the host's user id; a list matches any one | `user: auditor-1` |
| `attribute` | an [identity attribute](sign-in.md#identity-attributes) the caller has (a name, or a list of names they must all have), or attributes with the values that match | `attribute: region`, `attribute: { region: [region-a, region-b] }` |

`roles: [staff]` is a shorter way to write `match: { role: [staff] }`, and rules written that way keep working. A rule
has `roles` or `match`, not both.

What a rule grants:

- `hide` names dimensions and measures the caller may not use; `only` names the ones they may. A measure computed from a
  hidden one (derived, or a per-level measure) is hidden with it. A key the pack does not have stops the server at
  startup, so a typo cannot leave a key showing.
- A measure over the same column as a hidden dimension is not hidden by itself. A distinct count of it is an aggregate,
  but a `min` or `max` of a text column returns its values. Hide such measures too, or prefer `only`.
- `scope` adds row filters to every query the caller runs, like the row scope a sign-in gives the caller. It may filter
  on a hidden key: the server set it, not the caller.

Put the most trusted rule first. A rule with `match: { role: "*" }` matches everyone signed in, so it makes a good last
rule.

## Matching on an identity attribute

A sign-in can carry attributes about the caller: an assigned region or district, for example (see [Identity
attributes](sign-in.md#identity-attributes)). A rule's row filter can take its value from them, so one rule serves
everyone, each with their own rows:

```yaml
access:
  - match: { attribute: district }
    scope: [{ dimension: district, op: subtree, value: "{attribute:district}" }]
  - match: { role: "*" }
    scope: [{ dimension: owner, op: eq, value: "{user}" }]
```

- `{attribute:<name>}` is the caller's attribute, and `{user}` their user name. The value comes from the sign-in, never
  from the request or the model. The caller's tenant is the attribute `tenant`.
- An attribute with several values (two districts) fills a filter whose `op` is `in` or `not_in` with all of them. With
  any other `op`, the attribute must have exactly one value.
- **A rule that names an attribute the caller doesn't have does not match**, and the next rule is tried. That holds
  for `match`, and for a reference in `scope` that can't be filled (the attribute is missing, empty, or has several
  values where one is needed). If no rule is left, the caller doesn't get the pack. Nothing is ever answered with the
  filter left out.
- A misspelt reference (`{atribute:district}`, `{tenant}`) stops the server at startup, so it can't turn into a
  filter on the literal text.

## Rules only narrow

A rule never gives a caller more than the host already does. Its row filters are added to the pack's own and to the
ones the sign-in gives (a token's `scope`, a tenant). Its hidden keys are added to any the host keeps. The decision is
made in one place, Lenspack's policy, for every host.

## Where it is enforced

The engine refuses any query that names a hidden key (`NOT_PERMITTED`), whatever built it: a board widget, a board
filter or selection, a filter menu, explain, the chat's tools. Every path to a source goes through it, so nothing is
compiled or run over a hidden key. On top of that, everything that describes the pack leaves hidden keys out:

- the catalogue in every API response, its hierarchies cut above the first hidden level (a drill never steps into one),
  and suggestions in refusals;
- the chat model's prompt (catalogue and the pack's examples) and its `list_metrics` tool; `run_sql` is refused for such
  a caller, as raw SQL does not pass through the pack;
- the pack file (`GET /api/<pack>/pack`), which is refused to a caller with any hidden key;
- the compiled statement, which reads like the pack file: explain leaves it out, and so do the chat's `query` and
  `explain` tools.

A board that has a widget on a hidden key still opens, for shared boards and for a copy of one:

- that widget draws as "not available to you", and the rest as usual;
- a widget filter or a board filter's default selection on a hidden key keeps its key. Its value shows as
  `(hidden)` in every board config and version sent to such a caller;
- that is the only view of the board such a caller gets. A copy they make stores it (the value is not saved under
  their name). The chat model's prompt, its tools' results and the reviewer read the board the same way;
- titles and text widgets are shown as their authors wrote them.

Hidden keys are kept from use, not secret as names: a widget error names its key, and explain answers a hidden key
differently from an unknown one.

Pack descriptions, instructions and hints are shown to everyone who may open the pack: keep values out of them.

## Why rules live in `lenspack.yaml`

Access rules live in the deployment's config, not in the pack, because role names belong to a deployment and one
pack serves several. In Superset they sit beside the pack's datasets and dashboards in `superset.yaml`, for the same
reason.

---

**Next:** [Row scope and tenancy](scope-and-tenancy.md).

**Related:** [Who sees what](README.md) · [Configuration reference](../reference/config.md#packs) · [Refusal
codes](../reference/errors.md)
