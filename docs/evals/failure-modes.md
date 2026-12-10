# Failure modes

This page lists every kind of failure found so far in Lenspack's evals and live deployments. For each: what you see,
why it happens, what fixes or contains it, and the eval question that catches it. It is for people building an eval suite,
reviewing a deployment before launch, or deciding where to spend effort.

The failures come from three rounds: a synthetic health campaign, the same questions on real de-identified campaign
data, and the first live deployments inside Superset. Examples are described in general terms; no figures from real
data appear here.

## Where failures come from

```mermaid
flowchart LR
  q["Question"] --> m["Model<br/>reads the catalogue,<br/>calls tools, writes the reply"]
  m --> p["Pack and instructions<br/>what the words mean"]
  p --> e["Engine and host<br/>query, compute, layout,<br/>the app around it"]
  e --> d["Data<br/>what was recorded"]
  s["Scorer and harness<br/>how the reply is graded"] -.-> m
  classDef weak fill:none,stroke-dasharray:4 3
  class s weak
```

Each layer has its own section below. The lesson from all three rounds: **the model was the cause least often.**

- On real data, every wrong figure stated as fact came from the data, the pack or Lenspack's compute window, not the
  model's own reasoning.
- In live use, most failures were in the host, the deployment or the data.

Fix those first, then compare models.

## Data

The data is what it is. The fixes here are labels, notes and checks that make the assistant handle it honestly.

| What you see | Why | Fix or containment | The eval that catches it |
|---|---|---|---|
| A list of places "below target" is one short, every time, stated as fact | two places in different districts share a name; grouping by name merges them and averages one below the line with one above it | label places uniquely ("Name (district)"), or group by a code | a threshold question whose answer includes one of the duplicated names |
| A "per day" figure about three times too low; "days of stock left" three times too long | a few records are dated months after the campaign, and Lenspack averaged over the dataset's whole span | Lenspack now averages over the measure's own days, never past today, and the answer states the window ([the compute step](../features/compute.md#how-zeros-and-gaps-are-treated)); also cut stray records in the dataset | an average-per-day question on data with stray dates, with truth over the real span |
| A stock figure that is right but tells half the story | each transfer is logged by both sides, and the two logs differ | a dataset note or pack instruction: always name which side's records a figure comes from | an `ambiguous` question with each side as an alternative and the side's name as a disclosure word |
| Figures that can't all be true: more dispatched than received, a target that looks swapped | errors in the source or the pipeline | nothing in Lenspack fixes it; the reply should flag it, and the owner of the data should be told | a trap question where a careful reply mentions the inconsistency |
| Every answer is an honest zero | the deployment is pinned to a campaign with no activity; test campaigns sit in the same tables | a pre-launch check: non-zero activity under the deployment's scope | not a model eval: a launch checklist item |
| A "current" figure that depends on how you read it | records exist after the suite's "today" | accept both readings when the reply states its date | an `ambiguous` question with both readings |

## Pack and instructions

The pack says what the words mean. Most fixes here are one line in the pack or the instructions.

| What you see | Why | Fix or containment | The eval that catches it |
|---|---|---|---|
| The chat's headline number is slightly higher than the dashboard's tile | the obvious measure adds up each day's count, which counts some children twice; the tile adds each place's campaign total, read from its last day | define the measure the way the tile does; check every tile before launch | **tile vs chat**: one question per dashboard tile, truth taken from the tile's own query |
| None of the dashboard's tiles can be read as pack measures | the tiles use SQL expressions and filters the generated pack doesn't have | build the pack from the dashboard's charts: one measure per chart metric | "what does this tile show?" and "the same by district" for each tile |
| The right number, but no word on which definition it used | no model says which reading it took unless the instructions name the definitions | add [definitions](../concepts/definitions.md); tell the model to state the one it used | `ambiguous` questions: a silent pick scores `partial` |
| "I can't filter visits by place" | the instructions didn't list location among the visit fields | list the fields the model should know about | a filter question on that field |
| An honest "I can't" for something the data could answer | a measure or dataset was never added (freshness, a per-unit rate) | add it; until then, the refusal is the right answer | a `decline` with `why: pack`, flipped to `answer` once added |
| The deployment's own scope described as "a filter I didn't set" | the model didn't know the scope is imposed by the deployment | a pack instruction saying so | a question where scope matters, failed if the reply blames the person's filters |
| The chat groups by an amount instead of adding it up | a numeric column is groupable in Superset, so it became a dimension | keep measured numeric columns not groupable ([Datasets and dashboards](../hosts/superset/datasets-and-dashboards.md)); check the start-up log after any dataset change | a question that adds up that column |

## Model

These are the model's own slips: it had what it needed. Keep these questions in the suite. They are how you compare
models, and a reviewer or a larger model for escalation is how you contain them.

| What you see | Why | Fix or containment | The eval that catches it |
|---|---|---|---|
| Two right totals, and no ratio | small models sometimes won't divide numbers they already have | the `ratio` [compute step](../features/compute.md); scored `partial`, never a wrong figure | several-step arithmetic questions |
| The first page of a list read as the whole list ("none of the others…") | the reply missed the answer's note that the list was cut | answers carry a note when cut; row caps refuse rather than cut where possible | a question whose answer is longer than the default list length |
| An action offered that the person can't take ("remove this filter") while edits are off | the prompt didn't say what this person may do | the edit tools refuse for a person who may only view, but the reply can still offer; say in the pack instructions that the assistant doesn't edit here; a prompt that knows what this person may do is not built yet (related: [#136](https://github.com/theflywheel/lenspack/issues/136)) | with edits off, a question that tempts an edit; any offer to change the board fails |
| Long chains of deletes and re-adds to fix a layout | the tool didn't do what the model asked, and the model kept trying instead of saying so | fix the tool (below); stop a turn after repeated refusals | edit questions report tool calls and latency; a cap on calls per edit |
| English chart titles for a request in another language | the model wrote titles in English while replying in the person's language | a board language for titles, and the language is set per pack ([#152](https://github.com/theflywheel/lenspack/pull/152)) | the same edit asked in each deployment language |
| Extra changes nobody asked for (a tile resized, density toggled) | the model "tidied" while editing | the reviewer sends it back | a right board with collateral changes scores `partial` |

## Engine and host

Bugs in Lenspack or in the app around it. They are fixed in code; the eval question stays as a regression test.

| What you see | Why | Fix | The eval that catches it |
|---|---|---|---|
| Three tiles asked for in one row ended up stacked | sequential adds didn't fill the current row | fixed ([#18](https://github.com/theflywheel/lenspack/pull/18)) | "three KPI tiles across the top" |
| A move reported as done, chart still in place | "move X after Y" moved the wrong widget, and a no-op move wasn't an error | fixed ([#22](https://github.com/theflywheel/lenspack/pull/22), [#25](https://github.com/theflywheel/lenspack/pull/25)) | move questions with a `start_layout` and a `moved` check |
| On tabbed dashboards, tiles stacked into a tower, or every edit refused as "can't move charts" | two bugs: each new chart got its own Superset row instead of joining the row beside it; and the final tidy's reorder across tabs was read as a move | fixed ([#155](https://github.com/theflywheel/lenspack/pull/155), [#156](https://github.com/theflywheel/lenspack/pull/156)) | real tabbed layouts replayed in tests; "add a tab, then four tiles in one row" |
| A reply that says "I added the chart", then "I removed the chart I added" | the first round's words streamed before the reviewer's fix round | words after an edit now wait for the review | read the reply of every edit that went through a fix round |
| An hourly series came back empty | Superset cuts time in UTC; the pack's zone was local | such a series is refused with what works, and start-up warns about each affected column | an hourly series question under a non-UTC pack |
| A chart people asked for (an average daily change per place) can't be saved to the dashboard | Superset's chart can't do the same arithmetic, and the numbers would differ | the reply gives the figures and offers the nearest chart Superset can draw | an edit question for that chart, scored `declined_ok` with figures |
| One dataset returned for another, now and then | a race in the Superset version's name lookup | the plugin looks datasets up safely; the eval rig checks every name and retries | the rig's own check before any run |
| Panel and chart titles in the wrong language for a second pack | language was set per deployment | a language per pack ([#152](https://github.com/theflywheel/lenspack/pull/152)) | ask in each pack's language on a multi-pack server |
| The chat button never appeared | Superset served under a path (`/superset`); the plugin's links pointed at the root | every route uses Superset's application root | a deploy smoke test under a path: the button renders, the chat opens, no blocked loads |
| Not ready for a few minutes after deploy | the server refuses chats until it can check who is asking | retries while Superset starts ([#133](https://github.com/theflywheel/lenspack/pull/133)) | a deploy check, not a model eval |
| Turns of 35 to 65 seconds on very large dashboards | the whole board summary goes into every prompt; boards with hundreds of charts and dozens of tabs are large | open: send only the open tab, or a summary | a cost and latency budget on the largest real board |

## Scorer and harness

The eval can be wrong too. Each of these once marked a right answer wrong, or could let a wrong one through.

| What you see | Why | Fix | Still to watch |
|---|---|---|---|
| Right answers scored wrong | numbers written as "12.345", "12 345", "1,23,456", "fell 12%", a figure in the next sentence | the scorer reads all of these | read every miss by hand before reporting |
| A scorer-only pass rate 10 to 30 points below the hand check on new question sets | new wording the scorer hadn't seen | hand check, then fix the scorer and `--rescore` | keep doing it for every new set |
| A wrong number passes | a single-number question passes if any number in the reply matches | not fixed; the grounding check (numbers that appear in no tool output) is computed but not yet scored | read replies with many numbers |
| An eval passes, a deployment answers wrongly | saved answers are on in the deployment, off in the eval | ask fresh when testing a deployment by hand | stale saved answers aren't evaluated |
| A pass as an admin, a failure for a supervisor | the run used no row-level security | runs use the host's access by default; `--as-user` for others | run once as each kind of user |
| Results that can't be compared | a different build or a changed dataset under the same suite | note the build; `--check` the truth | keep the data fingerprint with each run |

## What a passing score does not prove

- **Synthetic scores are a ceiling.** Real data had problems the synthetic data never could.
- **One person wrote the questions, the answers and the hand checks** in each round so far. A second author for the
  ambiguous questions helps.
- **A right number from a wrong query still passes.** The query check only separates `partial` from `wrong`.
- **Follow-up questions are barely tested.** Most questions are one turn.
- **Edits are checked on an in-memory copy.** Saving to the host is tested elsewhere.
- **A frozen campaign is not live data.** Nothing yet tests "as of today" on data that changes.

---

**Next:** [Reference](../reference/README.md).

**Related:** [Evaluating Lenspack](README.md) · [Build an eval suite](build-a-suite.md) ·
[Letting a model query your database](../architecture/safe-querying.md) · [Refusal codes](../reference/errors.md)
