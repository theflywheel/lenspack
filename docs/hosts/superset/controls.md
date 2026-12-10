# What Lenspack enforces inside Superset

This page lists every control Lenspack applies when it runs inside Superset, on one page: who may use the chat, which
data and dashboards they reach, what the chat may change, and how much it may cost. Each row links to the page with
the detail. It is for Superset admins, security reviewers and anyone setting up a deployment.

## Two layers

Superset decides first. Lenspack can only narrow what Superset allows, never widen it.

```mermaid
flowchart LR
  subgraph superset["Superset decides"]
    who["who is signed in<br/>and their roles"]
    data["dataset access<br/>and row-level security"]
    dash["which dashboards they<br/>may open and edit"]
  end
  subgraph lenspack["Lenspack narrows"]
    cfg["superset.yaml<br/>the deployment's boundary"]
    rt["settings at runtime<br/>narrower still"]
  end
  who --> check["every request<br/>and every query"]
  data --> check
  dash --> check
  cfg --> check
  rt --> check
  check --> chat["what the chat may<br/>read and change"]
```

Two rules hold throughout:

- **When Lenspack can't tell, it shows less.** If Superset can't be asked, the person sees nothing until it can.
- **These controls bind the chat only.** What Superset shows on its own pages, and what people change in Superset's
  own edit mode, follow Superset's security as usual.

## The controls

### Who may use it

| Control | Superset decides | Lenspack adds | More |
|---|---|---|---|
| Signed-in identity | who is signed in; it signs each request to Lenspack | refuses any request without a fresh, valid signature | [Who is asking](identity.md#the-signed-identity) |
| One dashboard per request | the dashboard the request is about | refuses a request for any other dashboard | [One dashboard per request](identity.md#one-dashboard-per-request) |
| Who sees the Ask button | roles | `auth.users`: only some roles (default: everyone signed in), or people granted one by one | [Who can use the assistant](../../access/admin-access.md) |
| Who administers | roles | `auth.admins` (default `Admin`); an admin gets settings, not more data | [Who may administer](identity.md#who-may-administer) |
| Question limits and spend | nothing | per person per day, minute and hour; daily spend caps; refused before any model call | [Question limits](../../features/limits.md), [Costs](../../operating/costs.md#a-budget) |

### Which data

| Control | Superset decides | Lenspack adds | More |
|---|---|---|---|
| Datasets | the person's dataset, schema and database access | a dataset they can't read leaves the catalogue; a query that reads it is refused | [What each user sees](../../access/superset.md#what-each-user-sees) |
| Row-level security | the person's RLS rules | each simple rule becomes a filter on every query; a rule it can't translate keeps the whole dataset from them | [What each user sees](../../access/superset.md#what-each-user-sees) |
| Dashboard roles | `DASHBOARD_RBAC` | the data of that dashboard's charts, on that dashboard only | [Dashboard roles](../../access/superset.md#dashboard-roles-dashboard_rbac) |
| Datasets in the pack | nothing | `datasets:` lists the only datasets Lenspack reads | [Datasets and dashboards](datasets-and-dashboards.md) |
| Columns never used | nothing | excluded columns (names, phone numbers) never reach the pack | [Columns the pack never uses](datasets-and-dashboards.md#columns-the-pack-never-uses) |
| Pack access rules | nothing | hide keys or add row filters by role or user attribute | [Pack access rules](../../access/pack-rules.md) |
| Heavy queries | nothing | limits on rows, groups, points, time range and queries per question | [Query safety](../../operating/query-safety.md) |

### Which dashboards

| Control | Superset decides | Lenspack adds | More |
|---|---|---|---|
| Dashboards the chat is on | which dashboards the person may open | `dashboardScope: listed`: the chat only on the listed dashboards, for everyone | [Which dashboards the assistant is on](datasets-and-dashboards.md#which-dashboards-the-assistant-is-on) |
| Several packs | nothing | each pack lists its own dashboards; the dashboard picks the pack | [Several packs](packs.md) |

### What the chat may change

| Control | Superset decides | Lenspack adds | More |
|---|---|---|---|
| Edits at all | nothing | the `boardEdits` switch: off means answers only, for everyone | [Feature switches](../../operating/switches.md) |
| Who may edit | who may edit the dashboard (owners, `can_write`, admins) | `editPolicy: superset` (default) follows it | [Who may edit](identity.md#who-may-edit) |
| Where the chat may edit | nothing | `editScope: own`: only the person's own copies; shared dashboards stay as they are | [Where the chat may edit](../../features/personal-dashboards.md#where-the-chat-may-edit-editscope) |
| Personal copies | `can_write` on dashboards | the `personalDashboards` switch, and a limit per person | [Personal dashboards](../../features/personal-dashboards.md) |
| Protected tabs | nothing (Superset has no per-tab permissions) | `tabs.protected`, or `tabs.editable: own`: tabs the chat never changes | [Protected tabs](../../features/tabs.md#protected-tabs) |
| Tabs made by the chat | nothing | the `chatTabs` switch; `tabs.maxPerUser` (3) and `tabs.maxPerDashboard` (20) | [Tabs made through the chat](../../features/tabs.md#tabs-made-through-the-chat) |
| Playground tabs | nothing | the `playground` switch: viewers get tabs of their own, and edit only there | [The playground](../../features/tabs.md#the-playground) |
| Widgets per tab | nothing | `tabs.maxWidgetsPerTab`: `auto` is 1.5 times the fullest tab | [Tab limits](../../features/tabs.md#limits) |
| Every change reviewed | nothing | edits are staged, checked by a reviewer, saved as versions with undo, and logged | [Dashboard edits](../../features/dashboard-edits.md) |

## Changing controls while it runs

An admin can change most controls on the settings page or with an admin API key, without a redeploy. A change at
runtime can only narrow the boundary `superset.yaml` sets: fewer datasets, more filters, fewer dashboards, stricter
access. Widening it (more datasets, the host policy off) needs a change to the file and a redeploy. So a leaked admin
key can make the assistant reach less, never more.

See [What can change without a redeploy](runtime.md) and [The boundary narrows only](runtime.md#the-boundary-narrows-only).

## When Lenspack can't tell

- **Superset can't be asked** about a person: they see nothing for that request, and the next request asks again.
- **A row-level rule Lenspack can't translate** (`LIKE`, a function, a subquery): the whole dataset is kept from that
  person, and the log says which rule.
- **No identity key yet** at start-up: every request is refused, and `/readyz` answers 503, until Superset hands it
  over.
- **A tab rule it can't check**: before saving a layout, Lenspack checks that every protected tab is as Superset has
  it now, and refuses the save if not.

## The one switch that removes all this

`hostPolicy: off` makes every answer use Lenspack's own Superset account: anyone signed in reads every listed dataset
in full, with no row-level security. Lenspack warns at every start while it is on. See
[Turning it off](../../access/superset.md#turning-it-off-hostpolicy-off).

## In the code

| What | Where |
|---|---|
| The Superset plugin: signed identity, access checks | [`packages/hosts/superset/plugin/lenspack_superset.py`](../../../packages/hosts/superset/plugin/lenspack_superset.py) |
| Reading identity and access on the Lenspack side | [`identity.ts`](../../../packages/hosts/superset/src/identity.ts), [`access.ts`](../../../packages/hosts/superset/src/access.ts) |
| Which dashboards the chat is on | [`dashboard-scope.ts`](../../../packages/hosts/superset/src/dashboard-scope.ts), [`policy/src/board-scope.ts`](../../../packages/kernel/policy/src/board-scope.ts) |
| Tab rules | [`policy/src/tabs.ts`](../../../packages/kernel/policy/src/tabs.ts), [`superset/src/tabs.ts`](../../../packages/hosts/superset/src/tabs.ts) |
| The boundary that only narrows | [`policy/src/boundary.ts`](../../../packages/kernel/policy/src/boundary.ts), [`superset/src/boundary.ts`](../../../packages/hosts/superset/src/boundary.ts) |
| Query limits | [`policy/src/query-safety.ts`](../../../packages/kernel/policy/src/query-safety.ts) |
| The tests that check what each kind of user sees | [`packages/hosts/superset/test-access/`](../../../packages/hosts/superset/test-access) ([How access is tested](../../access/testing.md)) |

---

**Next:** [Install into Superset](install.md).

**Related:** [Access inside Superset](../../access/superset.md) · [Who is asking](identity.md) · [Tabs](../../features/tabs.md) ·
[Letting a model query your database](../../architecture/safe-querying.md#inside-superset)
