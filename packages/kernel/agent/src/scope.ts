// A deployment that pins every answer to part of the data (the host's row scope, ctx.scope): what the turn tells the
// model, so a figure of 0, or one that differs from what the person sees elsewhere, is explained by the scope it
// covers, not by a guess. A plain section of the prompt's stable part; empty without a scope.

import type { ScopeClause } from "@lenspack/core";
import type { Pack } from "@lenspack/pack";

const OPS: Record<ScopeClause["op"], string> = {
  eq: "is",
  neq: "is not",
  in: "is one of",
  not_in: "is none of",
  gte: "is at least",
  lte: "is at most",
  between: "is between",
  contains: "contains",
  subtree: "is within",
  segment: "includes",
};

const valueText = (v: ScopeClause["value"]) => (Array.isArray(v) ? v.map((x) => JSON.stringify(x)).join(", ") : JSON.stringify(v));

/** The scope in words, one clause after another: `Season (season) is "2026-spring"; only on stock: Region (region) is one of "North", "South"`. */
export function scopeWords(scope: readonly ScopeClause[], pack: Pick<Pack, "dimensions">): string {
  return scope
    .map((c) => {
      const d = pack.dimensions.find((x) => x.key === c.dimension);
      const name = d?.label && d.label !== c.dimension ? `${d.label} (${c.dimension})` : c.dimension;
      return `${c.entity ? `only on ${c.entity}: ` : ""}${name} ${OPS[c.op] ?? c.op} ${valueText(c.value)}`;
    })
    .join("; ");
}

/** The prompt's section for a pack whose every answer is pinned to a scope. Empty without one. */
export function scopeText(scope: readonly ScopeClause[] | undefined, pack: Pick<Pack, "dimensions">): string {
  if (!scope?.length) return "";
  return `\n\nSCOPE OF EVERY ANSWER:
Every figure you give covers only the rows where ${scopeWords(scope, pack)}. This is set by the deployment, not by the dashboard's filters.
- When a figure is 0, or the person says the dashboard shows something else, say which scope the figure covers (the line above).
- Do not blame a data refresh or delay for the difference.
- Never say a narrower filter explains why the dashboard shows a larger figure: a part cannot be larger than the whole.`;
}
