# Rights: using, viewing, editing, maintaining, usage and admin

This page lists what a signed-in person may *do*. That covers using the assistant at all, reading boards, making and
changing them, changing the pack's own boards, reading usage, and using the admin pages. It is for operators deciding who gets which right. What a person may *see* of
the data is in [Pack access rules](pack-rules.md) and [Row scope and tenancy](scope-and-tenancy.md).

## The rights

| right | lets a caller |
|---|---|
| **user** | use the assistant at all: boards, data, the chat and its button. Absent `users:`, everyone signed in. Admins always may |
| **viewer** (any user) | read the boards of the packs they may open, and ask questions about them |
| **editor** | make boards of their own, change, share and delete them |
| **maintainer** | also change the pack's own boards; implies editor |
| **usage** | read the AI usage page (`GET /api/_usage`), which names every user. Absent `usage:`, the maintainers |
| **admin** | open the admin panel, change settings and switches, manage saved answers, read the audit log. Absent `admins:`, anyone with a role named `admin` |

## Granting them in the standalone server

`editors`, `maintainers`, `usage`, `admins` and `users` in the `auth:` block list user names, `role:<name>` for anyone
with that role or group, or `"*"` for everyone signed in. Every sign-in kind takes them, except that `tokens` has no
`users` rule: there `users` is the list of tokens, and leaving a token out already keeps its holder out. A token's
own `edit`, `maintain` and `usage` add to them. `admin` under `password` has every right, and so does the one local
user under `none`.

```yaml
auth:
  kind: oidc
  # …
  editors: ["*"]                                 # everyone signed in may make boards
  maintainers: ["role:lens-maintainers"]         # these may change the pack's boards
  usage: ["role:lens-maintainers", "finance"]   # these may read who spent what
  admins: ["role:lens-admins", "ops-lead"]       # these may use the admin pages
  users: ["role:lens-users"]                     # only these (and admins) may use the assistant
```

A `role:` entry matches roles only, so a user named like a role gets nothing from it. Rights only add: listing
someone twice changes nothing.

Every request that changes something (edit operations, layout, restore, chat, create, copy, share, delete) needs the
editor right on that board; a viewer gets 403 from the board API. In the chat, a viewer may still ask questions; the
edit tools refuse, with a message the model passes on.

## Boards have owners

- **A board someone makes is theirs.** Until they share it, nobody else sees it (404, as if it did not exist). They
  share it with people by user name, with everyone signed in, or both. Those it is shared with, in the same tenant,
  may read it and save a copy, but not change it. Only the owner is told who else it is shared with. See
  [Sharing a board](#sharing-a-board).
- **The pack's own boards**, from its board files, have no owner: everyone who may open the pack reads them, and only
  a maintainer changes them. A changed board file lands as a new version at the next start, so an edit made in the
  app stays in the history.
- A board that the host keeps from a caller (a Superset dashboard they may not open) is neither listed nor opened.

`boardRights()` in the policy package decides this from the caller and the board, for every host.

## Sharing a board

A board someone makes is theirs, and nobody else sees it until they share it. Its owner shares it with people by user
name, with everyone signed in, or both. Everyone is off until the owner turns it on. Sharing gives view only. Those
it is shared with read the board and may save a copy (if they have the editor right). Only the owner changes, shares
or deletes it. Sharing stays within the tenant the board was made in: the same name in another tenant does not see
it. A board the host keeps from someone (in Superset, a dashboard they may not open) stays hidden from them, however
it is shared.

- `POST /api/<pack>/<board>/share` with `{ "everyone": false, "people": ["bob", "carol"] }` replaces who the board is
  shared with. Names are trimmed; the owner and repeats are dropped; at most 200 names. A user name matches whatever
  its case: `Bob` and `bob` are one person, and the first spelling is kept. `{ "shared": true }`, from older clients,
  shares with everyone and keeps the names; `{ "shared": false }` shares with nobody. The audit log records the
  action with the everyone flag and the number of names.
- Every board in a listing and a board response carries `shared`: shared with anyone at all. Its owner also gets
  `everyone` and `people`. Anyone else gets `everyone` (shared with everyone, or with them by name) and `owner`,
  never the other names. The board app lists such boards under **Shared with you**, and says which way each reached
  them.
- `GET /api/_people` lists names to share with, for editors only (403 for anyone else). It lists people who have used
  a pack the caller can open, and owners of boards there, in the caller's tenant. There is one entry per name, whatever
  its case.
  Lenspack has no user directory, so any other name may be typed too. Under `password` there is one user, so the list
  is empty and sharing with everyone is what remains.
- The board store keeps the names beside the board, not in its versions. In a database, `lenspack_boards.people`
  holds them (JSON); the `shared` column is the everyone flag. A store from an earlier release gets the column at
  start, and a board shared then stays shared with everyone.
- The names to offer are kept in the board store too, so they outlast a restart. It keeps user names only, per pack
  and tenant, in `lenspack_users` in a database (made at start). An earlier release ignores that table.

## Admin

The admin panel, the settings routes and the saved answers' routes ask one question, `mayAdminister`: does the
caller hold Lenspack's admin role? One rule, `admins`, gives it, read the same way for every sign-in, Superset
included. The sign-in only says who someone is and which roles they hold; Lenspack decides which of them are admins.

- **In the standalone server**, `auth.admins` lists user names and `role:<name>` entries. Left out, any sign-in role
  or group named `admin` counts, as before: a role from OpenID Connect claims, a login proxy's roles header or a
  token's `roles`. So if your identity provider has a group called `admin` and you set no rule, its members can
  administer Lenspack. Once the rule is set, a role that happens to be called `admin` counts only if the rule names
  it. The built-in password user is always an admin, and so is the one local user under `none`.
- **In Superset**, `auth.admins` in `superset.yaml` lists Superset role names, default `["Admin"]`: Superset's own
  admins, as before. With `["Lenspack admin"]`, a Superset Admin without that role gets no admin pages, and a Gamma
  or Alpha user with it does. See [Who is asking: who may administer](../hosts/superset/identity.md#who-may-administer).

Being an admin opens the admin pages and nothing else. It does not let anyone read more data, open more dashboards or
change more boards: those still follow the sign-in, the host and the pack rules.

A dashboard's edit right never makes someone an admin. Names on the usage board and in review reports are shown only
to admins who also hold the usage right. Others see the same figures with the user, the question text and the
session hidden. Every refusal is written to the audit log.

## Who may use the assistant

`users` switches the assistant on per person. Left out, everyone signed in may use it, as before. When it is set, only people
the rule names, and every admin, may use it. Anyone else gets a plain refusal ("The assistant isn't turned on for your
account") from every board, data and chat route. Inside Superset they also see no **Ask** button, and a Superset admin
turns it on for someone by giving them the role in Settings → List Users. See [Who is asking: who may use the
assistant](../hosts/superset/identity.md#who-may-use-the-assistant).

**Upgrading:** the keys are `auth.admins` and `auth.users`, in `lenspack.yaml` and in `superset.yaml`. Leaving them
out keeps today's behaviour:
- admins are anyone with a role named `admin` under `lenspack serve`, Superset's `Admin` role under Superset, and
  always the built-in `admin` under `password`;
- everyone signed in may use the assistant.

## Editing inside Superset

Inside Superset, edits follow Superset's own rights by default: whoever Superset lets edit that dashboard. See
[Who is asking: who may edit](../hosts/superset/identity.md#who-may-edit).

Anyone whose Superset roles may write dashboards may make or copy a dashboard of their own and change it freely, and
`editScope: own` limits chat edits to those. See [Personal dashboards and saved layouts](../features/personal-dashboards.md).

## Turning edits off for everyone

The `boardEdits` switch, off, makes the chat answer questions only, for everyone, admins included. See
[Feature switches](../operating/switches.md).

## Not built yet

- More of per-board sharing ([#6](https://github.com/theflywheel/lenspack/issues/6)): editors other than the owner,
  sharing with groups or roles, read-only links, and handing a board to another owner.

---

**Next:** [Pack access rules](pack-rules.md).

**Related:** [Sign-in](sign-in.md) · [The admin panel](../features/admin-panel.md) · [Policy](../concepts/policy.md)
