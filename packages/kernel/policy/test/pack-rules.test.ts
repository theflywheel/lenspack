import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { parsePackText, type Pack } from "@lenspack/pack";
import { describe, expect, it } from "vitest";

import { type PackRule, attributesOf, decide, firstRule, packRuleSchema, principalOf, ruleMatches, ruleScope } from "../src";

// One rule format for every host (pack-rules.ts): a rule matches on a user, a role or an identity attribute, and its
// row filters may name the caller. decide() applies it, and can only narrow.

const pack: Pack = parsePackText(readFileSync(fileURLToPath(new URL("../../../../examples/campaign/pack.yaml", import.meta.url)), "utf8"));
const rule = (r: unknown): PackRule => packRuleSchema.parse(r);
const who = (o: Parameters<typeof principalOf>[0]) => principalOf(o);

describe("the rule format", () => {
  it("takes roles (the shorthand) or match, one of them", () => {
    expect(() => rule({ roles: ["staff"] })).not.toThrow();
    expect(() => rule({ match: { role: "staff" } })).not.toThrow();
    expect(() => rule({ match: { user: ["ana", "id:7"], attribute: { region: ["region-a", "region-b"] } } })).not.toThrow();
    expect(() => rule({ roles: ["staff"], match: { role: "staff" } })).toThrow(/roles or with match/);
    expect(() => rule({ hide: ["visits"] })).toThrow(/roles or with match/);
    expect(() => rule({ match: {} })).toThrow(/a user, a role or an attribute/);
    expect(() => rule({ match: { attribute: {} } })).toThrow(/at least one attribute/);
    expect(() => rule({ match: { team: "x" } })).toThrow();
  });

  it("refuses a reference to the caller that isn't one, so a typo can't become a literal filter", () => {
    expect(() => rule({ match: { role: "*" }, scope: [{ dimension: "province", op: "eq", value: "{attribute:region}" }] })).not.toThrow();
    expect(() => rule({ match: { role: "*" }, scope: [{ dimension: "province", op: "in", value: ["{user}", "fixed"] }] })).not.toThrow();
    expect(() => rule({ match: { role: "*" }, scope: [{ dimension: "province", op: "eq", value: "{atribute:region}" }] })).toThrow(/not a reference/);
    expect(() => rule({ match: { role: "*" }, scope: [{ dimension: "province", op: "eq", value: "{attribute:}" }] })).toThrow(/not a reference/);
    expect(() => rule({ match: { role: "*" }, scope: [{ dimension: "province", op: "eq", value: "{tenant}" }] })).toThrow(/not a reference/);
  });
});

describe("ruleMatches", () => {
  it("matches a role (or any role with *), a user by name or host id, and every part it names", () => {
    const ana = { user: "ana", userId: 7, roles: ["staff"], attributes: { region: "region-a" } };
    expect(ruleMatches(rule({ roles: ["staff"] }), ana)).toBe(true);
    expect(ruleMatches(rule({ roles: ["*"] }), { user: "x" })).toBe(true);
    expect(ruleMatches(rule({ match: { user: "ana" } }), ana)).toBe(true);
    expect(ruleMatches(rule({ match: { user: "id:7" } }), ana)).toBe(true);
    expect(ruleMatches(rule({ match: { user: "id:7" } }), { user: "id:7" })).toBe(false);
    expect(ruleMatches(rule({ match: { role: ["viewer", "staff"] } }), ana)).toBe(true);
    // All parts must hold.
    expect(ruleMatches(rule({ match: { role: "staff", user: "bo" } }), ana)).toBe(false);
    expect(ruleMatches(rule({ match: { role: "staff", attribute: { region: "region-a" } } }), ana)).toBe(true);
    expect(ruleMatches(rule({ match: { role: "staff", attribute: { region: "region-b" } } }), ana)).toBe(false);
  });

  it("matches an attribute the caller has; a missing or empty one never matches (fail closed)", () => {
    expect(ruleMatches(rule({ match: { attribute: "region" } }), { user: "a", attributes: { region: "region-a" } })).toBe(true);
    expect(ruleMatches(rule({ match: { attribute: "region" } }), { user: "a" })).toBe(false);
    expect(ruleMatches(rule({ match: { attribute: "region" } }), { user: "a", attributes: { region: "" } })).toBe(false);
    expect(ruleMatches(rule({ match: { attribute: "region" } }), { user: "a", attributes: { region: [] } })).toBe(false);
    expect(ruleMatches(rule({ match: { attribute: ["region", "area"] } }), { user: "a", attributes: { region: "r" } })).toBe(false);
    // A list attribute matches when any of its values is wanted.
    expect(ruleMatches(rule({ match: { attribute: { area: ["a2", "a9"] } } }), { user: "a", attributes: { area: ["a1", "a2"] } })).toBe(true);
  });

  it("reads the host's tenant as the attribute tenant", () => {
    expect(attributesOf({ user: "a", tenant: "region-a", attributes: { tenant: "spoofed", area: ["x", ""] } })).toEqual({ tenant: ["region-a"], area: ["x"] });
    expect(ruleMatches(rule({ match: { attribute: { tenant: "region-a" } } }), { user: "a", tenant: "region-a" })).toBe(true);
  });
});

describe("ruleScope", () => {
  const scoped = (value: unknown, op = "eq") => rule({ match: { role: "*" }, scope: [{ dimension: "province", op, value }] });

  it("fills references from the identity: the user, an attribute, inside longer text", () => {
    expect(ruleScope(scoped("{user}"), { user: "ana" })).toEqual([{ dimension: "province", op: "eq", value: "ana" }]);
    expect(ruleScope(scoped("{attribute:region}"), { user: "a", attributes: { region: "region-a" } })).toEqual([{ dimension: "province", op: "eq", value: "region-a" }]);
    expect(ruleScope(scoped("north.{attribute:region}"), { user: "a", attributes: { region: "r1" } })![0]!.value).toBe("north.r1");
    expect(ruleScope(scoped("North"), { user: "a" })![0]!.value).toBe("North");
  });

  it("fills a list op from a list attribute; any other op takes exactly one value", () => {
    const area = { user: "a", attributes: { area: ["a1", "a2"] } };
    expect(ruleScope(scoped("{attribute:area}", "in"), area)![0]!.value).toEqual(["a1", "a2"]);
    expect(ruleScope(scoped(["{attribute:area}", "a9"], "in"), area)![0]!.value).toEqual(["a1", "a2", "a9"]);
    expect(ruleScope(scoped("{attribute:area}", "in"), { user: "a", attributes: { area: "a1" } })![0]!.value).toEqual(["a1"]);
    expect(ruleScope(scoped("{attribute:area}", "eq"), area)).toBeNull();
    expect(ruleScope(scoped("x.{attribute:area}", "eq"), area)).toBeNull();
    expect(ruleScope(scoped("{attribute:area}", "subtree"), { user: "a", attributes: { area: ["a1"] } })![0]!.value).toBe("a1");
  });

  it("is null when a reference names an attribute the caller doesn't have", () => {
    expect(ruleScope(scoped("{attribute:region}"), { user: "a" })).toBeNull();
    expect(ruleScope(scoped("{attribute:region}"), { user: "a", attributes: { region: "" } })).toBeNull();
    expect(ruleScope(scoped(["{attribute:region}", "x"], "in"), { user: "a" })).toBeNull();
  });
});

describe("decide with rules", () => {
  const north = { dimension: "province", op: "eq" as const, value: "North" };
  const RULES = [
    rule({ match: { role: "region-a-viewers" }, scope: [north] }),
    rule({ match: { attribute: "region" }, scope: [{ dimension: "province", op: "eq", value: "{attribute:region}" }] }),
    rule({ match: { user: "auditor-1" }, only: ["province", "visits"] }),
  ];

  it("takes the first rule that matches, with its filters filled in for this caller", () => {
    expect(decide(who({ user: "a", roles: ["region-a-viewers"], attributes: { region: "South" } }), pack, { rules: RULES })!.scope).toEqual([north]);
    expect(decide(who({ user: "b", attributes: { region: "South" } }), pack, { rules: RULES })!.scope).toEqual([{ dimension: "province", op: "eq", value: "South" }]);
    const auditor = decide(who({ user: "auditor-1" }), pack, { rules: RULES })!;
    expect(auditor.scope).toEqual([]);
    expect(auditor.hidden.has("delivered_by")).toBe(true);
  });

  it("keeps the pack from a caller no rule matches, and from one missing the attribute a rule needs", () => {
    expect(decide(who({ user: "nobody" }), pack, { rules: RULES })).toBeNull();
    // A rule that matches nobody (an attribute no sign-in gives) keeps the pack from everyone.
    expect(decide(who({ user: "a", roles: ["staff"] }), pack, { rules: [rule({ match: { attribute: "never-given" } })] })).toBeNull();
    // Matched by role, but its filter names an attribute the caller lacks: the next rule is tried, and none is left.
    const needs = [rule({ match: { role: "staff" }, scope: [{ dimension: "province", op: "eq", value: "{attribute:region}" }] })];
    expect(decide(who({ user: "a", roles: ["staff"] }), pack, { rules: needs })).toBeNull();
    expect(decide(who({ user: "a", roles: ["staff"] }), pack, { rules: [...needs, rule({ roles: ["staff"], scope: [north] })] })!.scope).toEqual([north]);
  });

  it("only narrows: the host's scope and the caller's stay, the rule's is added after them", () => {
    const village = { dimension: "village", op: "eq" as const, value: "V1" };
    const d = decide(who({ user: "b", scope: [village], attributes: { region: "South" } }), pack, { rules: RULES, host: { scope: [north] } })!;
    expect(d.scope).toEqual([north, village, { dimension: "province", op: "eq", value: "South" }]);
    expect(d.ctx.scope).toEqual(d.scope);
  });

  it("keeps the old roles rules working as before", () => {
    const old = [rule({ roles: ["staff"] }), rule({ roles: ["partner"], hide: ["delivered_by"], scope: [north] })];
    expect(decide(who({ user: "s", roles: ["staff"] }), pack, { rules: old })!.hidden.size).toBe(0);
    expect(decide(who({ user: "p", roles: ["partner"] }), pack, { rules: old })!.scope).toEqual([north]);
    expect(decide(who({ user: "x", roles: ["other"] }), pack, { rules: old })).toBeNull();
  });

  it("carries attributes through principalOf only when there are some", () => {
    expect(principalOf({ user: "a", attributes: {} })).not.toHaveProperty("attributes");
    expect(principalOf({ user: "a", attributes: { region: "r" } }).attributes).toEqual({ region: "r" });
    expect(firstRule(RULES, principalOf({ user: "a", attributes: { region: "r" } }))!.rule).toBe(RULES[1]);
  });
});
