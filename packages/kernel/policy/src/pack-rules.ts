import { type ScopeClause, filterClauseSchema } from "@lenspack/core";
import { z } from "zod";

// A pack's access rules, in one format for every host: who a rule is for (a user, a role, an identity attribute), and
// what it grants (hide or only, and row filters). The first rule that matches the caller decides; no match, no pack.
// A rule's row filters may name the caller ("{user}", "{attribute:boundary}"): the value comes from the identity the
// host signed, never from the request or the model. A rule that names an attribute the caller does not have does not
// match (fail closed), and the next rule is tried. decide() (index.ts) applies the rule; this file only says whether
// one matches and what its filters read for this caller.

/** An identity attribute's value, as a host or sign-in gives it: one text, or a list (several areas). */
export type AttributeValue = string | string[];

/** What a rule reads of the caller: the user, their host id, roles, attributes and tenant. */
export type RuleSubject = { user: string; userId?: string | number; roles?: readonly string[]; attributes?: Readonly<Record<string, AttributeValue>>; tenant?: string };

const name = z.string().min(1);
const oneOrMany = z.union([name, z.array(name).min(1)]);

/**
 * Who a rule is for. Every part it names must hold:
 * - user: a user name or "id:<n>" (the host's user id), or a list of them (any one);
 * - role: a role or group, or a list (any one); "*" for everyone signed in;
 * - attribute: an attribute the caller has (a name, or a list of names they must all have), or attribute names with
 *   the values that match ({ region: [region-a, region-b] }: the caller's region is one of them).
 */
export const ruleMatchSchema = z
  .object({
    user: oneOrMany.optional(),
    role: oneOrMany.optional(),
    attribute: z.union([name, z.array(name).min(1), z.record(name, oneOrMany)]).optional(),
  })
  .strict()
  .refine((m) => m.user !== undefined || m.role !== undefined || m.attribute !== undefined, { message: "match names a user, a role or an attribute" })
  .refine((m) => !(m.attribute && typeof m.attribute === "object" && !Array.isArray(m.attribute) && !Object.keys(m.attribute).length), { message: "match.attribute names at least one attribute" });
export type RuleMatch = z.infer<typeof ruleMatchSchema>;

/** A reference to the caller in a row filter's value: {user}, or {attribute:<name>}. */
const REFERENCE = /\{(user|attribute:([A-Za-z0-9_.-]+))\}/g;
/** Anything in braces that looks like a reference, so a misspelt one ({atribute:x}, {attribute:}) stops the start. */
const LOOKS_LIKE = /\{[A-Za-z]+(?::[^}]*)?\}/g;

/** Why a row filter's value has a reference that isn't one, or null. */
export function referenceProblem(value: unknown): string | null {
  const values = Array.isArray(value) ? value : [value];
  for (const v of values) {
    if (typeof v !== "string") continue;
    for (const m of v.matchAll(LOOKS_LIKE)) {
      REFERENCE.lastIndex = 0;
      const ok = REFERENCE.exec(m[0]);
      if (!ok || ok[0] !== m[0]) return `"${m[0]}" is not a reference to the caller: write {user} or {attribute:<name>}`;
    }
  }
  return null;
}

/**
 * Who may open a pack, and what of it they see. Rules are tried in order and the first that matches the caller decides:
 * hide (or only) names the dimensions and measures they may not (or only may) use, and scope adds row filters to every
 * query they run. A caller no rule matches does not see the pack. A pack with no rules is open to everyone signed in.
 * `roles: [a, b]` is shorthand for `match: { role: [a, b] }`; a rule has one or the other.
 */
export const packRuleSchema = z
  .object({
    /** Roles or groups this rule is for; "*" for everyone signed in. Shorthand for match: { role: … }. */
    roles: z.array(name).min(1).optional(),
    /** Who this rule is for: a user, a role, an identity attribute, or several (all must hold). */
    match: ruleMatchSchema.optional(),
    hide: z.array(name).optional(),
    only: z.array(name).optional(),
    /** Row filters; a value may name the caller: "{user}", "{attribute:<name>}". */
    scope: z.array(filterClauseSchema).optional(),
  })
  .strict()
  .refine((r) => !(r.hide && r.only), { message: "a rule has hide or only, not both" })
  .refine((r) => (r.roles === undefined) !== (r.match === undefined), { message: "a rule says who it is for with roles or with match, one of them" })
  .superRefine((r, ctx) => {
    for (const [i, c] of (r.scope ?? []).entries()) {
      const p = referenceProblem(c.value);
      if (p) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["scope", i, "value"], message: p });
    }
  });
export type PackRule = z.infer<typeof packRuleSchema>;

const list = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** The caller's attributes, with their tenant as the attribute "tenant" (the host's tenant wins over a same-named one). */
export function attributesOf(who: RuleSubject): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(who.attributes ?? {})) {
    const values = list(v).filter((x) => typeof x === "string" && x !== "");
    if (values.length) out[k] = values;
  }
  if (who.tenant) out.tenant = [who.tenant];
  return out;
}

/** Whether a rule is for this caller, by who it names alone (its row filters are read by ruleScope). */
export function ruleMatches(rule: Pick<PackRule, "roles" | "match">, who: RuleSubject): boolean {
  const roles = who.roles ?? [];
  const hasRole = (r: string) => r === "*" || roles.includes(r);
  if (rule.roles) return rule.roles.some(hasRole);
  const m = rule.match;
  if (!m) return false;
  if (m.user !== undefined && !list(m.user).some((u) => (u.startsWith("id:") ? who.userId !== undefined && who.userId !== null && String(who.userId) === u.slice(3) : u === who.user))) return false;
  if (m.role !== undefined && !list(m.role).some(hasRole)) return false;
  if (m.attribute !== undefined) {
    const attrs = attributesOf(who);
    if (typeof m.attribute === "string" || Array.isArray(m.attribute)) {
      if (!list(m.attribute).every((a) => attrs[a]?.length)) return false;
    } else if (!Object.entries(m.attribute).every(([a, want]) => (attrs[a] ?? []).some((v) => list(want).includes(v)))) return false;
  }
  return true;
}

/** Ops whose value is a list: a list attribute fills it. Any other op takes one value per reference. */
const LIST_OPS = new Set(["in", "not_in"]);

/**
 * A rule's row filters for this caller, its references filled in from the identity; null when one names an attribute
 * the caller does not have, or one with several values where the op takes one (then the rule does not match). A
 * reference that is the whole value takes the attribute's values; inside longer text, its one value.
 */
export function ruleScope(rule: Pick<PackRule, "scope">, who: RuleSubject): ScopeClause[] | null {
  if (!rule.scope?.length) return [];
  const attrs = attributesOf(who);
  const valuesOf = (ref: string): string[] | null => (ref === "user" ? [who.user] : (attrs[ref.slice("attribute:".length)] ?? null));
  const out: ScopeClause[] = [];
  for (const c of rule.scope) {
    const many = LIST_OPS.has(c.op);
    const fill = (v: unknown): unknown[] | null => {
      if (typeof v !== "string" || !v.includes("{")) return [v];
      REFERENCE.lastIndex = 0;
      const whole = REFERENCE.exec(v);
      if (whole && whole[0] === v) return valuesOf(whole[1]!);
      let missing = false;
      const text = v.replace(REFERENCE, (_, ref: string) => {
        const got = valuesOf(ref);
        if (!got || got.length !== 1) missing = true;
        return got?.[0] ?? "";
      });
      return missing ? null : [text];
    };
    const values: unknown[] = [];
    for (const v of Array.isArray(c.value) ? c.value : [c.value]) {
      const got = fill(v);
      if (!got?.length) return null;
      values.push(...got);
    }
    let value: ScopeClause["value"];
    if (Array.isArray(c.value) || many) value = values as ScopeClause["value"];
    else if (values.length === 1) value = values[0] as ScopeClause["value"];
    else return null;
    out.push({ ...c, value } as ScopeClause);
  }
  return out;
}

/** The first of a pack's rules that is for this caller, with its row filters filled in for them; null: none is. */
export function firstRule<R extends PackRule>(rules: readonly R[], who: RuleSubject): { rule: R; scope: ScopeClause[] } | null {
  for (const rule of rules) {
    if (!ruleMatches(rule, who)) continue;
    const scope = ruleScope(rule, who);
    if (scope) return { rule, scope };
  }
  return null;
}
