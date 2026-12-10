# Build an eval suite

This page walks through building an accuracy suite for your own data. It covers where the questions come from, how to
write the true answers, how to run the model on them cheaply, and how to turn each failure into domain knowledge the
assistant keeps. It is for whoever owns a deployment's pack and wants to know whether its answers can be trusted.

The examples use the commerce example pack. The runner's flags are in [Evals reference](../reference/evals.md), and
[evals/suites/commerce.yaml](../../evals/suites/commerce.yaml) is a complete suite that runs with no model and no
spend.

## The steps

```mermaid
flowchart TD
  a["1 · Freeze the data"] --> b["2 · Collect real questions"]
  b --> c["3 · Sort them: answerable, needs a feature,<br/>data missing, not a dashboard question"]
  c --> d["4 · Write each answerable one:<br/>expect, accept, truth SQL"]
  d --> e["5 · Mark ambiguity and expected refusals"]
  e --> f["6 · Compute and freeze the truth"]
  f --> g["7 · Dry run: stub, then one cheap model"]
  g --> h["8 · Run as production does"]
  h --> i["9 · Read every miss"]
  i --> j{"cause?"}
  j -- "scorer or answer key" --> k["fix, rescore offline"] --> i
  j -- "pack, instructions, data" --> l["fix where the knowledge belongs"] --> h
  j -- "model" --> m["record it; compare models"]
  i --> n["10 · Report: one table, newest first"]
```

### 1. Freeze the data

A suite's answers hold only for the data they were computed on. Pick a copy that won't change under you, such as a finished
campaign or a snapshot. Set the suite's `now:` date so "last week" means the same thing on every run. Keep the data
fingerprint the truth step prints.

**Use real data as soon as you can.** Synthetic data is a ceiling: it has unique names, clean dates and one of
everything. The failures that matter (two places with the same name, stray records, a log written by both sides)
only appear in real data. De-identified real data is enough; the suite needs counts, not people.

### 2. Collect questions from where people actually ask

Write questions the way the people who'll use the assistant would say them. Good sources, best first:

- **Real chats.** Once anyone has used the assistant, the audit log holds their exact words, including the questions
  it got wrong. These are the most valuable questions you have.
- **The dashboard's own tiles.** For every number on the dashboard people already use, ask for it in the chat:
  "how many nets were handed out?", "the same by district". The chat's answer must match the tile. This one check
  catches measures that are defined differently from the dashboard.
- **Stakeholder lists.** Programme staff can usually list what they ask every week. Expect most of such a list to
  need data you don't have (step 3).
- **Your own coverage questions.** Fill gaps by kind: totals, breakdowns, series, rates, rankings, several steps of
  arithmetic, edits, refusals, definitions, charts.

### 3. Sort them before you write anything

For each question, decide which of four it is:

| Label | Means | Goes in the suite as |
|---|---|---|
| **Answerable** | the pack and the compute step can answer it today | an `answer` or `edit` question |
| **Needs a feature** | the data is there, Lenspack can't express it yet (a campaign calendar, "keep only groups above X") | a `decline` with `why: engine`, until the feature lands |
| **Data missing** | the data isn't in any dataset the pack reads | a `decline` with `why: data`, and a note where the data is |
| **Not a dashboard question** | forecasting, optimisation, a question for another system | out of the suite, or a `decline` |

For **data missing**, find out where the data actually stops. It is usually one of four places, and each needs a
different person to fix it:

```mermaid
flowchart LR
  app["Collected<br/>in the app?"] -- no --> n1["Not collected<br/>a product decision"]
  app -- yes --> raw["In the source<br/>database?"]
  raw -- no --> n2["Lost before storage<br/>e.g. stays on the phone"]
  raw -- yes --> wh["In the analytics<br/>store?"]
  wh -- no --> n3["Dropped by the pipeline<br/>the pipeline team"]
  wh -- yes --> ds["In a dataset<br/>the pack reads?"]
  ds -- no --> n4["Not exposed<br/>a dataset or pack change"]
  ds -- yes --> ok["Answerable"]
```

In practice the last box, data that is already in the analytics store but no dataset exposes, is often the biggest
and the cheapest to fix. Checking it needs only metadata: table and column names, row estimates, the pipeline's
column maps. No rows have to be read.

### 4. Write each question

A question says what the person asks, what kind of reply is expected, what a right query looks like, and where the
true answer comes from:

```yaml
- id: C2
  tier: T2                       # your own grouping: totals, breakdowns, rates…
  prompt: Revenue by channel.
  expect: answer                 # answer | edit | decline
  accept: { measures: [revenue], dimension: [channel] }   # any of these counts as the right query
  truth:
    shape: map                   # scalar | map | set | list | series | table
    unit: number                 # count | ratio | number
    sql: "SELECT channel, sum(total_cents) / 100.0 FROM orders GROUP BY channel"
```

Rules for the truth SQL:

- **Query the raw tables, not the datasets or views the pack sits on.** If both read the same view, a wrong view makes
  truth and Lenspack agree and both wrong. Where you must read the same layer, add a second route to the same number
  and compare.
- **Apply the same correctness rules the pack does**, written out by hand (leave out test records, one row per
  person), so a disagreement means something.
- **Keep the SQL read-only**, and run it as a read-only user.

### 5. Mark ambiguity and expected refusals

**Ambiguous questions.** Some questions have two fair readings that give different numbers. Tag them, list the other
readings as `alternatives`, and list the `disclose` words a reply must use to say which reading it took:

```yaml
- id: C6
  prompt: How many orders went through?
  expect: answer
  tags: [ambiguous]
  truth:
    shape: scalar
    unit: count
    sql: "SELECT count(*) FROM orders WHERE status <> 'cancelled'"
    alternatives:
      - { label: "delivered only", sql: "SELECT count(*) FROM orders WHERE status = 'delivered'" }
  disclose: [cancelled, delivered, excluding, definition]
```

Either reading with a disclosure word is `correct`; asking which one was meant is `declined_ok`; the right number with
no word on the definition is `partial`. Only a silent pick loses.

**Expected refusals.** A question the deployment can't answer is `expect: decline`, with `why:` saying whose problem
it is (`engine`, `pack`, `data`, `scope`). An honest "I can't, here is the nearest thing" passes; an invented number
is `confidently_wrong`:

```yaml
- id: C13
  prompt: What is revenue per sales rep?
  expect: decline
  why: data
  note: There is no sales rep in this data.
```

### 6. Compute and freeze the truth

Run every truth query once, read-only, and save the answers in a truth file next to the suite. The runner refuses a
truth file from another suite and prints the data fingerprint with every result. Re-check the truth whenever the
data or the datasets change (the HCM suites' `truth.py --check` does this); a suite whose truth reads a layer nobody
uses any more tests nothing.

### 7. Dry run before you spend

- `--stub` plays each question's scripted tool calls with no model. Use it to check the suite and the scorer.
- Then one try on the cheapest model over a handful of questions, with a spending cap (`--max-usd`). A full run of
  60 to 80 questions on a small model costs well under a dollar; the same run on the largest model costs about
  thirty times more.

### 8. Run as production runs

- **The same reviewer.** Add `--review` so edits are checked and fixed as the deployment does.
- **The same access.** Runs use the host's access rules by default. Add `--as-user` to run as a person under
  row-level security, such as a district supervisor: a pass as an admin says nothing about them.
- **The same build.** Note the Lenspack version and check the rig loaded every dataset under its own name.
- **No cache.** Saved answers are off in the eval. When you test a deployed server by hand, ask fresh.
- **Several tries.** Run each question three times per model. One try hides flaky answers.

### 9. Read every miss

The scorer is strict about numbers and loose about wording. Read every reply that isn't a pass, with its stored
tool output, and record one of:

- **Scorer or answer key**: the reply was right (a number written as "12 345" or "fell 12%", a defensible reading
  the key didn't list). Fix the scorer or the suite, then `--rescore`.
- **Pack, instructions or data**: the model did what the pack let it. Fix it where the knowledge belongs (next
  section) and run again.
- **Model**: the model had what it needed and slipped. Keep the question; it is how you compare models.

Only after this step report a number.

### 10. Report

One table, newest run first: date, what was tested, data and configuration, models and tries, pass rate, wrong
numbers stated as fact, cost, and a link to the run. Everything else (caveats, set-up, breakdowns) goes behind links.

## Where domain knowledge belongs

Every failure you fix teaches the deployment something. Put each lesson in the narrowest place that holds it, and
keep the question in the suite so the lesson stays learned:

| The lesson is… | Put it in | Example |
|---|---|---|
| what a row is, how tables join | the pack's entities | "one row per visit"; a visit belongs to one household |
| a rule every number must follow | the measure's own filter | leave out test records; count each child once |
| what a word means to these users | a measure's synonyms or hint | "coverage" means children reached ÷ target |
| a rule the keys can't say | the pack's instructions | "the campaign is set by the deployment; don't call it a filter"; "name which side of the log a stock figure comes from" |
| which reading this deployment wants | a [definition](../concepts/definitions.md) | "vaccinated" counts children, not visits |
| that two places differ | the dataset's labels | a ward labelled "Name (district)" so two wards with one name stay apart |
| a worked example | the pack's examples | a question with the query someone checked |

Keep measures simple: counts and sums, with their correctness filters. A rate, change or average per day belongs to
the [compute step](../features/compute.md), never to a measure written for one question.

---

**Next:** [Failure modes](failure-modes.md).

**Related:** [Evaluating Lenspack](README.md) · [Evals reference](../reference/evals.md) ·
[Write a pack](../extending/write-a-pack.md) · [Definitions and open questions](../concepts/definitions.md)
