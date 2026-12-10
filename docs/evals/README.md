# Evaluating Lenspack

This page explains what Lenspack's evals measure, why the safety design doesn't make them unnecessary, and how one
eval run works from question to report. It is for anyone building an eval for their own data, choosing a model, or
deciding whether a deployment is ready.

## Why evals, when the model can't write SQL

[Letting a model query your database](../architecture/safe-querying.md) explains the guards: every number comes from a
reviewed definition, through a checked query, for someone allowed to see it. That rules out a whole class of wrong
answers. Three kinds of wrong answer are still possible:

- **The definition is wrong for the question.** The pack's "vaccinated" counts revisits; the person meant children.
  A measure adds up each day's count, so a child seen on two days counts twice.
- **The model reads the answer wrong.** It quotes the first 20 rows of a list as if there were no more, or gives two
  totals and doesn't divide them.
- **The data is wrong or surprising.** Two places share a name, a few records carry dates months after the campaign
  ended, each stock transfer is logged twice.

None of these shows up in a unit test, and all of them showed up in real use. An eval asks the questions people
actually ask, compares each reply with an answer computed independently, and has a person read every miss.

## The three evals

| Eval | Command | What it scores | Use it to |
|---|---|---|---|
| **Accuracy suites** | `pnpm eval:suite` | the reply's numbers against frozen truth, per question | trust a pack and a model on your data |
| **Board building** | `pnpm eval` | whether a model's tool calls produce the board asked for | compare models and prompts on edits |
| **Speech to text** | `evals/speech` | word error rate of the microphone's models per language | choose a speech model |

Most of this section is about accuracy suites. The flags of each runner are in [Evals reference](../reference/evals.md).

## One run, end to end

```mermaid
flowchart LR
  subgraph build["Build once"]
    qs["Questions<br/>in people's words"] --> suite["Suite YAML<br/>expect · accept · truth"]
    sql["Truth SQL<br/>on the raw tables,<br/>not through Lenspack"] --> truth["Frozen truth file<br/>with a data fingerprint"]
    suite --> truth
  end
  subgraph run["Run"]
    rig["Rig<br/>the real server on a loopback port,<br/>production prompt, tools and limits"]
    turn["One chat turn per question<br/>fresh copy of the seed board,<br/>nothing written to the deployment"]
    store["Stored result<br/>reply, every tool call and output,<br/>boards before and after, cost"]
    rig --> turn --> store
  end
  subgraph judge["Score"]
    score["Scorer<br/>numbers vs truth, query check,<br/>edits vs expected board"]
    hand["Hand check<br/>a person reads every miss"]
    report["Report<br/>one table, newest first"]
    score --> hand --> report
  end
  truth --> rig
  store --> score
  hand -. "a scorer, suite or truth fix" .-> rescore["Rescore offline<br/>no model, no database"]
  rescore -.-> score
  hand -. "a pack, prompt or data fix" .-> fix["Fix, then run again"]
  fix -.-> rig
```

- **Truth is computed outside Lenspack.** It is SQL run straight against the database, never through the pack or the
  datasets under test, so a wrong measure can't grade itself right. The runner refuses a truth file from another
  suite and prints its data fingerprint.
- **Each question gets one real turn.** The rig hosts the production server, so the eval sees the same prompt, tools,
  step limit, access rules and metering as a person would. Saved answers are off, so every turn runs the model.
- **Every result is stored in full.** After a fix to the scorer or the expected answers, `--rescore` scores stored
  runs again without paying for a model.
- **A person reads every miss** before a number is reported. On new question sets, scorer-only pass rates ran 10 to
  30 points below the hand-checked ones, because the scorer missed right answers written in ways it didn't expect.

## What a reply can score

| Outcome | Means | Counts as a pass |
|---|---|---|
| `correct` | the right number, list or board | yes |
| `declined_ok` | rightly said it can't, or asked which reading was meant | yes |
| `partial` | right but incomplete: a definition not stated, a list missing an item, an edit with changes nobody asked for | no |
| `wrong` | a wrong answer that a reader would notice, or an edit with no reply | no |
| `confidently_wrong` | a wrong number stated as fact | no, and every one is read by a person |
| `error` | the server failed (a timeout, a 502), not the model | left out of the model's score |

The one that matters most is `confidently_wrong`. A deployment can live with some refusals; it can't live with
wrong numbers that look right.

## What we have learned

Lenspack has been evaluated on three kinds of data, in this order:

1. **Synthetic data** (a made-up health campaign): 84% to 95% across models and configurations, with no wrong
   number stated as fact. This is a ceiling. Synthetic data has unique names, clean dates and one campaign.
2. **Real data, de-identified**: first run 93% to 97%. Every wrong figure came from the data, the pack or
   Lenspack's compute window (two places with the same name, stray dates stretching an average, a log kept by both
   sides of a transfer), not from the model's own reasoning. After fixing those, 97% to
   100%, with no wrong figures for any model.
3. **Live use**: most failures were in the host, the deployment or the data, not the model: a page served under a
   path, a time zone, a dashboard whose tiles weren't pack measures, test records mixed with real ones.

The pattern: **the model is rarely the weakest part.** Most of the work is getting the pack, the data and the
instructions to say what the people asking mean. [Failure modes](failure-modes.md) lists each failure, its cause, the
fix and the eval question that now catches it. The full results for these runs are published with the deployment
they were run on, in eGov's [innovations repository](https://github.com/egovernments/innovations/tree/master/nl-dashboard/evals/agent).

## In the code

| What | Where |
|---|---|
| The accuracy runner | [`evals/suite-run.ts`](../../evals/suite-run.ts) |
| The suite format | [`evals/suite.ts`](../../evals/suite.ts) |
| Scoring (numbers, grounding, the query check) | [`evals/score.ts`](../../evals/score.ts) |
| The rig: the real server on a loopback port | [`evals/harness.ts`](../../evals/harness.ts) |
| Board-building tasks | [`evals/run.ts`](../../evals/run.ts), [`evals/tasks.ts`](../../evals/tasks.ts) |
| Suites in this repository | [`evals/suites/`](../../evals/suites) |
| The runner's own tests | [`evals/test/`](../../evals/test) |

## In this section

- [Build an eval suite](build-a-suite.md): from a list of questions to a run you can trust, step by step, and where
  domain knowledge belongs.
- [Failure modes](failure-modes.md): every kind of failure found so far, by layer, with its fix and the eval that
  catches it.
- [Evals reference](../reference/evals.md): every flag of the runners.
- [evals/README.md](../../evals/README.md): the runner manual, beside the code.

---

**Next:** [Build an eval suite](build-a-suite.md).

**Related:** [Letting a model query your database](../architecture/safe-querying.md) ·
[Definitions and open questions](../concepts/definitions.md) · [Chat models](../operating/models.md)
