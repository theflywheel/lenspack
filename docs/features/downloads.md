# Downloads

This page explains how people download the data behind a widget, or behind a chat answer, as a CSV or Excel file.
It covers how to turn it on, who may use it, and what stops a file. It is for operators deciding whether to offer downloads.

Downloads are off until the config turns them on. Once on, a person who may download sees:

- a **download** button on each widget that shows data, which offers CSV or Excel (.xlsx) and exports the widget's
  data under the filters picked on the board;
- **Download all rows: CSV · Excel** under each data call in a chat answer's
  [How this was worked out](explain.md) line. It runs that call's query again in full, at the time it first ran,
  so "the last 30 days" is the same 30 days.

A file holds every row, not only the rows the widget or the answer showed, up to a limit the server sets.

## Turning it on

In `lenspack.yaml`:

```yaml
export: true                         # on, with the defaults below
# or
export:
  maxRows: 100000                    # rows in one file at most (default 100,000)
  pageRows: 5000                     # rows read per statement (default 5,000)
  formats: [csv, xlsx]               # the formats offered (default both)
  who: ["role:analyst", "ops-lead"]  # who may download; absent: everyone who can see the data
  concurrent: 2                      # downloads running at once on this server (default 2)
  maxSeconds: 600                    # a download still reading after this long stops (default 600)
```

`export: false`, or a block with `enabled: false`, keeps downloads off.

## Who may download

`who` lists user names (in any case), `role:<name>` for anyone with that role, or `"*"` for everyone signed in. Left
out, everyone who can see the data may download it. The server checks the rule on every download, and `GET /api`
tells the app whether to show the buttons, so a person the rule leaves out sees none.

A download is a query like any other: it runs under the person's row scope and hidden keys, on a board they can open.
It gives nobody more data than the board or the chat already shows them.

## What stops a file

- **Rows are read a page at a time.** Each page is its own statement, under the source's timeout, kept under the
  source's own row cap, and never kept in the source's cache. Rows are written to the file as they come, so the server
  holds at most one page at a time.
- **A file stops at `maxRows`**, or after `maxSeconds`, and says so: a last line in a CSV, or a line on the
  **About** sheet of an Excel file. An Excel file also stops at Excel's own limit of 1,048,575 rows; a CSV can hold
  more.
- **A few at a time.** At most `concurrent` downloads run at once, and each person runs one at a time. One more is
  told to try again (`429`).
- **Text a spreadsheet would run as a formula** (starting with `=`, `@`, or `+` or `-` before anything but a number)
  is written as text, so opening the file runs nothing.

## The audit log

Every download, allowed or refused, is an audit line with `action: "export"`. Its `export` record says what was
exported (the widget, or the chat answer's query in words), the filters, the format, how many rows and whether the
file stopped short. It never holds a row of the data.

## For developers

- `GET /api/<pack>/<board>/export?widget=<id>&format=csv|xlsx` downloads a widget's data, with the board's filter
  selections as `f_<field>` parameters.
- `GET /api/<pack>/<board>/export?q=<query JSON>&now=<ISO time>&format=csv|xlsx` downloads a chat answer's query.
- In your own React app, give `BoardProvider`'s host an `exports` entry (`{ formats, maxRows, download }`) and each
  widget shows the button.

## Not built yet

- Downloads inside Superset. Superset has its own CSV and Excel downloads on its charts.

---

**Next:** [Saved answers](saved-answers.md).

**Related:** [How this was worked out](explain.md) · [Rights](../access/rights.md) ·
[Configuration reference](../reference/config.md)
