import { describeQuery } from "@lenspack/engine";
import type { Pack } from "@lenspack/pack";

import type { DataCall } from "./tools";
import type { TurnResult } from "./turns";

// Earlier replies, as a later turn's model reads them. A chat panel sends the conversation back with each question,
// and a panel that keeps only the words of each reply (the Superset panel does) leaves out the tool calls behind
// them. Reading a figure with no query behind it, a model "corrected" its own earlier answers ("I had not run any
// queries before them"), and said a chart it had added the turn before "was already on the board".
//
// Each turn's record (turns.ts) keeps what the turn queried and what it changed, under the key the panel sent the
// question with, for the person who asked on that board only. A later turn is told, for each earlier reply whose
// record it finds, what the reply was based on; and in every case that the calls behind earlier replies are not
// shown, which is no reason to doubt them. This is turn logic: it knows nothing of HTTP or of any host.

/** How much of the record a later turn is told: queries per reply, characters per query, replies, a question's characters. */
export const EARLIER_LIMITS = { queries: 8, queryChars: 240, replies: 8, questionChars: 100 };

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What a turn's data calls asked, in plain words: each query as its answer card words it; a SQL statement said as one. */
export function queriedLines(calls: readonly DataCall[], pack: Pack): string[] {
  const lines = calls.map((c) => {
    if (c.tool === "run_sql") return `a read-only SQL statement (${c.rowCount} ${c.rowCount === 1 ? "row" : "rows"})`;
    try {
      return describeQuery(c.query, pack, { now: c.now, data: c.data });
    } catch {
      return `a ${c.query.kind} query`;
    }
  });
  const unique = [...new Set(lines.map((l) => cut(l.replace(/\s+/g, " ").trim().replace(/\.$/, ""), EARLIER_LIMITS.queryChars)))];
  return unique.length > EARLIER_LIMITS.queries ? [...unique.slice(0, EARLIER_LIMITS.queries), `${unique.length - EARLIER_LIMITS.queries} more`] : unique;
}

/** A message of the conversation as a chat client sends it (the AI SDK's UI message, or any of the same shape). */
export type HistoryMessage = { role: string; parts?: readonly unknown[]; metadata?: unknown };

const textOf = (m: HistoryMessage) =>
  (m.parts ?? [])
    .map((p) => (p && typeof p === "object" && (p as { type?: unknown }).type === "text" ? String((p as { text?: unknown }).text ?? "") : ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

/** Whether an assistant message carries its own tool calls (a client that keeps them): then nothing need be said of it. */
const hasToolParts = (m: HistoryMessage) => (m.parts ?? []).some((p) => !!p && typeof p === "object" && /^(tool-|dynamic-tool)/.test(String((p as { type?: unknown }).type ?? "")));

/** The key the client sent an earlier reply's question with (metadata.turnKey), when it kept one. */
export function replyKeyOf(m: HistoryMessage): string | null {
  const k = m.metadata && typeof m.metadata === "object" ? (m.metadata as { turnKey?: unknown }).turnKey : undefined;
  return typeof k === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(k) ? k : null;
}

/** What a turn changed on the board, in words, from its record. */
function changedText(r: TurnResult): string {
  const to = r.to ?? r.from;
  if (!(to > r.from)) return "board unchanged";
  const c = r.changes;
  const quote = (xs: string[]) => xs.slice(0, 4).map((t) => `“${cut(t, 60)}”`).join(", ") + (xs.length > 4 ? ` and ${xs.length - 4} more` : "");
  const parts = c ? [c.added.length ? `added ${quote(c.added)}` : "", c.removed.length ? `removed ${quote(c.removed)}` : "", c.changed.length ? `changed ${quote(c.changed)}` : "", c.other ? "changed the title, a filter or the layout" : ""].filter(Boolean) : [];
  return `saved board v${r.from} → v${to}${parts.length ? `: ${parts.join("; ")}` : ""}`;
}

/** One earlier reply's line: what its record says it was based on, or that there is no record. */
function replyLine(question: string, r: TurnResult | undefined): string {
  const asked = question ? `Reply to “${cut(question, EARLIER_LIMITS.questionChars)}”` : "Reply";
  if (!r || r.state !== "done") return `- ${asked}: no record kept (asked long ago, or before a restart).`;
  const read = r.queries?.length ? `queried ${r.queries.join("; ")}` : "no data queried";
  return `- ${asked}: ${read}; ${changedText(r)}${r.failed ? "; the turn did not finish" : ""}.`;
}

/** What the model is told whenever the conversation holds an earlier reply: the calls behind it are not shown. */
export const EARLIER_REPLIES_RULE = [
  "- The conversation shows only the words of your earlier replies, not the tool calls behind them (queries and edits). Those calls were made: an earlier figure is not unchecked, and an earlier change is not unmade, because no tool call is visible.",
  "- Never correct, retract or apologise for an earlier reply on that ground, and never say you had not queried a figure or had not checked it. Correct an earlier figure only when a query in this turn returns a different one, and then say which figure changed.",
  "- Never say an earlier change did not happen, or that a widget was already on the board before you added it, unless list_versions shows it: the current board already includes every change an earlier reply made.",
].join("\n");

/**
 * The prompt section about the conversation's earlier replies, for the board part of the system prompt: the rule
 * above, and what each earlier reply that still has a record was based on (oldest first). `recall` finds a record by
 * the client's key, for this user and board only. Empty when the conversation holds no earlier reply that lacks its
 * own tool calls.
 */
export function earlierRepliesText(messages: readonly HistoryMessage[], recall: (key: string) => TurnResult | undefined): string {
  const replies: { question: string; key: string | null }[] = [];
  let question = "";
  for (const m of messages) {
    if (m.role === "user") question = textOf(m);
    else if (m.role === "assistant" && !hasToolParts(m) && textOf(m)) replies.push({ question, key: replyKeyOf(m) });
  }
  if (!replies.length) return "";
  const lines = replies.slice(-EARLIER_LIMITS.replies).map(({ question, key }) => ({ key, line: replyLine(question, key ? recall(key) : undefined) }));
  const listed = lines.some((l) => l.key) ? `\n- What each earlier reply was based on, as recorded when it ran (oldest first):\n${lines.map((l) => `  ${l.line}`).join("\n")}` : "";
  return `\n\nEARLIER REPLIES IN THIS CHAT:\n${EARLIER_REPLIES_RULE}${listed}`;
}
