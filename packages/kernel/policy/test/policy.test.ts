import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { catalogueFrom, parsePackText, type Pack } from "@lenspack/pack";
import { describe, expect, it } from "vitest";

import { ADMIN_ROLE, API_KEY_ROLE, PASSWORD_ROLE, apiKeyAdmin, apiKeyNameOk, viaApiKey, adminAccessModesFrom, adminMenuHint, passwordNameOk, adminSurfaceFrom, surfacePlan, mayUseUnder, userAccessModesFrom, usersUnder, DEFAULT_HIDDEN_REASON, PASSWORD_ADMIN, PASSWORD_ADMIN_RIGHTS, adminAccessModeFrom, adminUsersFrom, matchesEntry, mayDownload, passwordAdmin, rightsUnder, type Identity, type PackRule, accessNote, adminRights, mayUse, answerView, boardGrant, boardRights, contextFor, decide, deploymentContextSchema, hiddenKeys, holds, mayAdminister, otherTenant, principalOf, recordRights, reportsOn, sharingShown, shownConfig, showsStatement } from "../src";

// The policy kernel alone: no server, no source. Who a caller is in, what of
// a pack they may use out. The server tests (serve/test/auth, access) prove
// the same rules end to end.

const campaign = parsePackText(readFileSync(fileURLToPath(new URL("../../../../examples/campaign/pack.yaml", import.meta.url)), "utf8"));
const pack: Pack = {
  ...campaign,
  examples: [
    { question: "Visits by distributor", query: { kind: "breakdown", measure: "visits", dimension: "delivered_by", limit: 10, sort: "desc" } },
    { question: "Visits", query: { kind: "value", measure: "visits" } },
  ] as Pack["examples"],
};
const north = { dimension: "province", op: "eq" as const, value: "North" };
const village = { dimension: "village", op: "eq" as const, value: "V1" };
const reason = { dimension: "not_delivered_reason", op: "eq" as const, value: "away" };
const RULES: PackRule[] = [
  { roles: ["staff"] },
  { roles: ["partner"], hide: ["delivered_by"], scope: [north] },
  { roles: ["auditor"], only: ["province", "visits"] },
];

describe("principalOf", () => {
  it("settles rights: maintain implies edit, usage follows maintain unless set, rights by role only add", () => {
    expect(principalOf({ user: "a" })).toEqual({ user: "a", roles: [], edit: false, usage: false });
    expect(principalOf({ user: "m", maintain: true })).toEqual({ user: "m", roles: [], edit: true, maintain: true, usage: true });
    expect(principalOf({ user: "m", maintain: true, usage: false }).usage).toBe(false);
    const rights = { editors: ["*"], maintainers: ["role:leads"], usage: ["finance"] };
    expect(principalOf({ user: "kofi", roles: ["leads"] }, rights)).toMatchObject({ edit: true, maintain: true, usage: false });
    expect(principalOf({ user: "finance" }, rights)).toMatchObject({ edit: true, usage: true });
    // A role: entry is for roles: a user named like one gets nothing from it.
    expect(principalOf({ user: "role:leads" }, rights).maintain).toBeUndefined();
  });

  it("is idempotent, and keeps the host's limits", () => {
    const once = principalOf({ user: "p", roles: ["x"], tenant: "t", scope: [north], hidden: ["village"], packs: ["campaign"], grants: ["/a"], readOnly: "no" }, { editors: ["*"], maintainers: [] });
    expect(principalOf(once)).toEqual(once);
    expect(once).toMatchObject({ tenant: "t", scope: [north], hidden: ["village"], packs: ["campaign"], grants: ["/a"], readOnly: "no" });
  });
});

describe("decide", () => {
  const as = (roles: string[], extra: Partial<Identity> = {}) => principalOf({ user: "u", roles, ...extra });

  it("is null (404) for a pack the caller may not open: not in their packs, or no rule matches", () => {
    expect(decide(as([], { packs: ["other"] }), pack)).toBeNull();
    expect(decide(as([], { packs: ["other"] }), pack, { name: "other" })).not.toBeNull();
    expect(decide(as(["nobody"]), pack, { rules: RULES })).toBeNull();
    expect(decide(as(["nobody"]), pack)).not.toBeNull();
    expect(decide(as(["nobody"]), pack, { rules: [{ roles: ["*"] }] })).not.toBeNull();
  });

  it("takes the first rule, in the rules' order, that the caller's roles match", () => {
    expect(decide(as(["partner", "staff"]), pack, { rules: RULES })!.hidden.size).toBe(0);
    expect([...decide(as(["partner"]), pack, { rules: RULES })!.hidden]).toEqual(["delivered_by"]);
    const auditor = decide(as(["auditor"]), pack, { rules: RULES })!;
    expect(auditor.hidden.has("province") || auditor.hidden.has("visits")).toBe(false);
    expect(auditor.hidden.has("district")).toBe(true);
  });

  it("only narrows: the pack's scope, then the caller's, then the rule's; the host's hidden keys and the rule's together", () => {
    const d = decide(as(["partner"], { scope: [village], hidden: ["not_delivered_reason"], tenant: "t1" }), pack, { rules: RULES, host: { scope: [reason], now: new Date(0) } })!;
    expect(d.scope).toEqual([reason, village, north]);
    expect([...d.hidden].sort()).toEqual(["delivered_by", "not_delivered_reason"]);
    // The host's own hidden keys are marked as the host's, with its reason; the rule's are not.
    expect(d.ctx).toEqual({ scope: [reason, village, north], now: new Date(0), tenant: "t1", hidden: d.hidden, accessHidden: { keys: new Set(["not_delivered_reason"]), reason: DEFAULT_HIDDEN_REASON } });
    // A host-hidden measure takes what is computed from it along.
    expect(decide(as([], { hidden: ["households_delivered"] }), pack)!.hidden.has("delivery_rate")).toBe(true);
  });

  it("keeps an entity the host hides: its measures, what is computed from them, and the dimensions only it has", () => {
    const d = decide(as([], { hiddenEntities: ["project"], scope: [{ entity: "task", ...village }] }), pack)!;
    for (const k of ["target_type", "household_target", "household_coverage", "coverage_points"]) expect(d.hidden.has(k)).toBe(true);
    // A conformed dimension the caller can still read elsewhere stays.
    for (const k of ["province", "district", "visits", "delivered_by"]) expect(d.hidden.has(k)).toBe(false);
    expect(d.ctx).toMatchObject({ hiddenEntities: new Set(["project"]), scope: [{ entity: "task", ...village }] });
  });

  it("says why the host keeps what it keeps, names a kept entity nowhere, and says so up front when it keeps everything", () => {
    const why = "your Superset access doesn't include it. A Superset admin can give you access.";
    const d = decide(as([], { hiddenEntities: ["project"], hiddenReason: why }), pack)!;
    expect(d.ctx.accessHidden!.reason).toBe(why);
    expect(d.ctx.accessHidden!.keys.has("project")).toBe(true);
    expect(d.ctx.accessHidden!.keys.has("household_target")).toBe(true);
    expect(d.catalogue(catalogueFrom(pack)).entities.map((e) => e.key)).toEqual(["task"]);
    expect(d.notice).toBeNull();
    expect(accessNote(d.ctx)).toMatch(/do not say the pack lacks it/);
    expect(accessNote(d.ctx)).toContain(why);
    // Every entity kept: nothing to answer from, said before any model is asked.
    const none = decide(as([], { hiddenEntities: ["task", "project"], hiddenReason: why }), pack)!;
    expect(none.notice).toBe(`None of this assistant's data is available to you: ${why}`);
    // Keys a pack rule hides are not the host's: no reason, no notice, no note.
    const ruled = decide(as(["auditor"]), pack, { rules: RULES })!;
    expect([ruled.ctx.accessHidden, ruled.notice, accessNote(ruled.ctx)]).toEqual([undefined, null, null]);
  });

  it("keeps a board the host hides from its caller, whoever owns it", () => {
    const who = as([], { hiddenBoards: ["superset-2"], maintain: true });
    expect(boardRights(who, { id: "superset-2" })).toEqual({ view: false, edit: false });
    expect(boardRights(who, { id: "superset-1" })).toEqual({ view: true, edit: true });
    expect(boardRights(as([], { hiddenBoards: ["b_1"] }), { id: "b_1", owner: "u" })).toEqual({ view: false, edit: false });
    expect(principalOf({ user: "u", hiddenBoards: ["x"], hiddenReason: "r" })).toMatchObject({ hiddenBoards: ["x"], hiddenReason: "r" });
  });

  it("leaves the context as it was for a caller with no limits", () => {
    const host = { tenant: "t1" };
    const d = decide(as([]), pack, { host })!;
    expect(d.ctx).toEqual(host);
    expect(d.pack()).toBe(pack);
    expect(d.catalogue(catalogueFrom(pack))).toEqual(catalogueFrom(pack));
  });

  it("refuses a caller of another tenant on a pinned pack, and lets a tenant narrow an unpinned one", () => {
    // No access at all, whatever the rules grant, so no host can forget to check.
    expect(decide(as(["staff"], { tenant: "t2" }), pack, { rules: RULES, host: { tenant: "t1" } })).toBeNull();
    expect(otherTenant({ tenant: "t2" }, { tenant: "t1" })).toBe(true);
    expect(otherTenant({ tenant: "t1" }, { tenant: "t1" })).toBe(false);
    expect(decide(as([], { tenant: "t1" }), pack, { host: { tenant: "t1" } })!.ctx.tenant).toBe("t1");
    // A caller without a tenant reads the pack's own; on an unpinned pack, a tenant narrows it.
    expect(decide(as([]), pack, { host: { tenant: "t1" } })!.ctx.tenant).toBe("t1");
    expect(decide(as([], { tenant: "t2" }), pack)!.ctx.tenant).toBe("t2");
  });

  it("builds a caller's board view from their engine context: the one view every reader of the board uses", () => {
    const partner = decide(as(["partner"]), pack, { rules: RULES })!;
    const staff = decide(as(["staff"]), pack, { rules: RULES })!;
    const config = { widgets: {}, filters: [{ field: "delivered_by", default: { values: ["Ann"] } }] };
    expect(shownConfig(config, partner.ctx)).toEqual(partner.board({ config }).config);
    expect(shownConfig(config, partner.ctx).filters[0]!.default.values).toEqual(["(hidden)"]);
    expect(shownConfig(config, staff.ctx)).toBe(config);
    // The compiled statement goes with the pack file: not for a caller with hidden keys.
    expect(showsStatement(partner.ctx)).toBe(false);
    expect(showsStatement(staff.ctx)).toBe(true);
  });

  it("shows the caller the pack, catalogue and boards without what is hidden", () => {
    const d = decide(as(["partner"]), pack, { rules: RULES })!;
    expect(d.pack().examples.map((e) => e.question)).toEqual(["Visits"]);
    const c = d.catalogue(catalogueFrom(pack));
    expect(c.dimensions.map((x) => x.key)).not.toContain("delivered_by");
    const board = { id: "b", config: { widgets: { w: { query: { kind: "value", measure: "visits", filters: [{ dimension: "delivered_by", op: "in", value: ["Ann"] }] } } } } };
    expect(d.board(board).config.widgets.w.query.filters).toEqual([{ dimension: "delivered_by", op: "in", value: ["(hidden)"] }]);
    expect(d.board(null)).toBeNull();
    // A board filter's default selection on a hidden key is that key's data too.
    const filtered = { config: { widgets: {}, filters: [{ field: "delivered_by", default: { values: ["Ann"] } }, { field: "visit_type", default: { values: ["home"] } }] } };
    expect(d.board(filtered).config.filters).toEqual([{ field: "delivered_by", default: { values: ["(hidden)"] } }, { field: "visit_type", default: { values: ["home"] } }]);
  });

  describe("entities the host opens on one board only (Superset's dashboard roles)", () => {
    const why = "your Superset access doesn't include it. A Superset admin can give you access.";
    const onB = { entity: "project", ...north };
    // Reads neither entity in general; on board superset-2, the host opens project, with a row scope on it.
    const rbac = as([], { hiddenEntities: ["task", "project"], hiddenReason: why, boardEntities: { "superset-2": { entities: ["project"], scope: [onB] } } });

    it("reads them on that board, with their row scope, and marks the context with the grant", () => {
      const d = decide(rbac, pack, { board: "superset-2" })!;
      expect(d.ctx.hiddenEntities).toEqual(new Set(["task"]));
      expect(d.hidden.has("household_target")).toBe(false);
      expect(d.hidden.has("visits")).toBe(true);
      expect(d.scope).toEqual([onB]);
      expect(d.ctx.onBoard).toEqual({ board: "superset-2", entities: ["project"] });
      expect(d.catalogue(catalogueFrom(pack)).entities.map((e) => e.key)).toEqual(["project"]);
      expect(d.notice).toBeNull();
    });

    it("reads nothing more anywhere else: another board, no board (the catalogue), or a board the caller may not open", () => {
      for (const board of ["superset-3", undefined, "explain", "b_1"]) {
        const d = decide(rbac, pack, { board })!;
        expect([board, d.ctx.hiddenEntities, d.ctx.onBoard, d.scope]).toEqual([board, new Set(["task", "project"]), undefined, []]);
        expect(d.notice).toBe(`None of this assistant's data is available to you: ${why}`);
      }
      const shut = principalOf({ ...rbac, hiddenBoards: ["superset-2"] });
      expect(decide(shut, pack, { board: "superset-2" })!.ctx.hiddenEntities).toEqual(new Set(["task", "project"]));
    });

    it("can't open what the host doesn't keep in the first place, and takes no scope for what it doesn't open", () => {
      const reads = as([], { hiddenEntities: ["task"], boardEntities: { "superset-2": { entities: ["project", "nope"], scope: [onB, { entity: "task", ...village }, north] } } });
      expect(boardGrant(reads, "superset-2")).toBeNull();
      const d = decide(reads, pack, { board: "superset-2" })!;
      expect([d.ctx.onBoard, d.scope, d.ctx.hiddenEntities]).toEqual([undefined, [], new Set(["task"])]);
      const opens = as([], { hiddenEntities: ["task", "project"], boardEntities: { "superset-2": { entities: ["project"], scope: [onB, { entity: "task", ...village }, north] } } });
      expect(boardGrant(opens, "superset-2")).toEqual({ entities: ["project"], scope: [onB] });
      // A board id that is an Object property name is no grant.
      expect(boardGrant(opens, "constructor")).toBeNull();
    });

    it("still narrows by the pack's own rules", () => {
      const d = decide(principalOf({ ...rbac, roles: ["auditor"] }), pack, { rules: RULES, board: "superset-2" })!;
      expect(d.hidden.has("household_target")).toBe(true);
      expect(d.ctx.onBoard).toEqual({ board: "superset-2", entities: ["project"] });
    });

    it("comes through principalOf", () => {
      expect(principalOf({ user: "u", boardEntities: { b: { entities: ["x"] } } }).boardEntities).toEqual({ b: { entities: ["x"] } });
    });
  });

  it("stops at an unknown key, so a typo cannot leave a key showing", () => {
    expect(() => hiddenKeys(pack, { hide: ["deliverd_by"] })).toThrow(/deliverd_by/);
  });
});

describe("mayDownload", () => {
  it("no rule: everyone who can see the data; a rule: the names in any case, roles, ids and everyone", () => {
    const ann = { user: "Ann", userId: 7, roles: ["analyst"] };
    expect(mayDownload(undefined, ann)).toBe(true);
    expect(mayDownload([], ann)).toBe(false);
    expect(mayDownload(["*"], ann)).toBe(true);
    expect(mayDownload(["ann"], ann)).toBe(true);
    expect(mayDownload(["role:analyst"], ann)).toBe(true);
    expect(mayDownload(["id:7"], ann)).toBe(true);
    expect(mayDownload(["bob", "role:admin", "id:8"], ann)).toBe(false);
    // A role entry matches roles only, whatever the user is called.
    expect(mayDownload(["role:analyst"], { user: "role:analyst", roles: [] })).toBe(false);
  });
});

describe("boardRights", () => {
  const editor = principalOf({ user: "ann", edit: true, tenant: "t1" });
  const maintainer = principalOf({ user: "mo", maintain: true });

  it("pack boards: everyone reads, maintainers change", () => {
    expect(boardRights(editor, {})).toEqual({ view: true, edit: false });
    expect(boardRights(maintainer, {})).toEqual({ view: true, edit: true });
  });

  it("people's boards: the owner changes; others read them once shared, in the owner's tenant", () => {
    expect(boardRights(editor, { owner: "ann", tenant: "t1" })).toEqual({ view: true, edit: true });
    expect(boardRights(editor, { owner: "ann", tenant: "t2" })).toEqual({ view: false, edit: false });
    expect(boardRights(maintainer, { owner: "ann" })).toEqual({ view: false, edit: false });
    expect(boardRights(maintainer, { owner: "ann", shared: true })).toEqual({ view: true, edit: false });
    expect(boardRights(principalOf({ user: "ann", tenant: "t1" }), { owner: "ann", tenant: "t1" })).toEqual({ view: true, edit: false });
  });

  it("a board shared by name: its owner, the people named and, with everyone, the rest of its tenant read it; nobody else", () => {
    const as = (user: string, tenant = "t1") => principalOf({ user, edit: true, tenant });
    const byName = { owner: "ann", tenant: "t1", shared: true, everyone: false, people: ["bob"] };
    expect(boardRights(as("ann"), byName)).toEqual({ view: true, edit: true });
    expect(boardRights(as("bob"), byName)).toEqual({ view: true, edit: false });
    expect(boardRights(as("cy"), byName)).toEqual({ view: false, edit: false });
    expect(boardRights(as("bob", "t2"), byName)).toEqual({ view: false, edit: false });
    const toAll = { ...byName, everyone: true };
    expect(boardRights(as("cy"), toAll)).toEqual({ view: true, edit: false });
    expect(boardRights(as("cy", "t2"), toAll)).toEqual({ view: false, edit: false });
    // A name matches whatever its case.
    expect(boardRights(as("BOB"), byName)).toEqual({ view: true, edit: false });
    expect(boardRights(as("bob"), { ...byName, people: ["Bob"] })).toEqual({ view: true, edit: false });
    // A board the host keeps from the caller stays hidden, however it is shared, even from its owner.
    const hiding = (user: string) => principalOf({ user, edit: true, tenant: "t1", hiddenBoards: ["b_1"] });
    for (const user of ["ann", "bob", "cy"]) expect(boardRights(hiding(user), { ...toAll, id: "b_1" })).toEqual({ view: false, edit: false });
    expect(boardRights(hiding("bob"), { ...byName, id: "b_2" })).toEqual({ view: true, edit: false });
    // Not shared: everyone false and nobody named, whatever an old `shared` says.
    expect(boardRights(as("bob"), { owner: "ann", tenant: "t1", shared: true, everyone: false, people: [] })).toEqual({ view: false, edit: false });
  });

  it("tells only a board's owner who it is shared with by name; others learn whether it is everyone's", () => {
    const board = { owner: "ann", tenant: "t1", shared: true, everyone: true, people: ["bob"] };
    expect(sharingShown(principalOf({ user: "ann", tenant: "t1" }), board)).toEqual(board);
    expect(sharingShown(principalOf({ user: "bob", tenant: "t1" }), board)).toEqual({ owner: "ann", tenant: "t1", shared: true, everyone: true });
    expect(sharingShown(principalOf({ user: "ann", tenant: "t2" }), board)).toEqual({ owner: "ann", tenant: "t1", shared: true, everyone: true });
    expect(sharingShown(principalOf({ user: "bob", tenant: "t1" }), { ...board, everyone: false })).toEqual({ owner: "ann", tenant: "t1", shared: true, everyone: false });
  });
});

describe("holds", () => {
  it("trusts a caller with no grants listed with every one; else only what is listed", () => {
    expect(holds({}, "/x")).toBe(true);
    expect(holds({})).toBe(true);
    expect(holds({ grants: ["/x"] }, "/x")).toBe(true);
    expect(holds({ grants: ["/x"] }, "/y")).toBe(false);
    expect(holds({ grants: [] })).toBe(false);
  });
});

describe("the deployment's own records", () => {
  it("are the host's admins' to read, with user names only for those with the usage right", () => {
    expect(recordRights({ user: "a", roles: ["admin"], usage: true })).toEqual({ settings: true, telemetry: true, usernames: true, audio: true });
    expect(recordRights({ user: "a", roles: ["admin"], usage: false })).toEqual({ settings: true, telemetry: true, usernames: false, audio: true });
    expect(recordRights({ user: "b", roles: ["Gamma"], maintain: true })).toEqual({ settings: false, telemetry: false, usernames: false, audio: false });
    expect(recordRights({ user: "c" })).toEqual({ settings: false, telemetry: false, usernames: false, audio: false });
  });
  it("are reported on by the user whose turn it was, in their own tenant", () => {
    expect(reportsOn({ user: "ana" }, { user: "ana" })).toBe(true);
    expect(reportsOn({ user: "ben" }, { user: "ana" })).toBe(false);
    expect(reportsOn({ user: "ana", tenant: "t2" }, { user: "ana", tenant: "t1" })).toBe(false);
    expect(reportsOn({ user: "ana", tenant: "t1" }, { user: "ana", tenant: "t1" })).toBe(true);
  });
});

describe("the deployment's context", () => {
  const map = deploymentContextSchema.parse({
    "superset-12": { campaign: "Round 2" },
    visits_a: { campaign: "Round 1", campaignType: "door-to-door", country: "A" },
    "role:Supervisor-B": { country: "B" },
    "*": { country: "Z" },
  });
  it("takes each field from the board, then the datasets, then the roles, then *", () => {
    expect(contextFor(map, { board: "superset-12", datasets: ["visits_a"], roles: [] })).toEqual({ campaign: "Round 2", campaignType: "door-to-door", country: "A" });
    expect(contextFor(map, { board: "superset-9", datasets: [], roles: ["Supervisor-B"] })).toEqual({ campaign: null, campaignType: null, country: "B" });
    expect(contextFor(map, { board: null, datasets: [], roles: [] })).toEqual({ campaign: null, campaignType: null, country: "Z" });
    expect(contextFor({}, { board: "x" })).toEqual({ campaign: null, campaignType: null, country: null });
  });
  it("refuses a mapping it can't read", () => {
    expect(deploymentContextSchema.safeParse({ x: { region: "A" } }).success).toBe(false);
    expect(deploymentContextSchema.safeParse({ x: "A" }).success).toBe(false);
    expect(deploymentContextSchema.safeParse({ x: { country: 3 } }).success).toBe(false);
    expect(deploymentContextSchema.safeParse({ x: { country: "" } }).success).toBe(false);
  });
});

describe("admin rights", () => {
  it("are the admin role only, never a dashboard's edit right; usernames need the usage right too", () => {
    expect(mayAdminister({ roles: ["admin"] })).toBe(true);
    expect(mayAdminister({ roles: ["Alpha", "editor"] })).toBe(false);
    expect(mayAdminister({})).toBe(false);
    expect(adminRights(principalOf({ user: "ana" }))).toMatchObject({ administer: false, users: false });
    expect(adminRights(principalOf({ user: "ana", maintain: true, edit: true }))).toMatchObject({ administer: false, users: false });
    expect(adminRights(principalOf({ user: "ana", roles: ["admin"], usage: true }))).toMatchObject({ administer: true, users: true });
    expect(adminRights(principalOf({ user: "ana", roles: ["admin"], usage: false }))).toMatchObject({ administer: true, users: false });
    // A read-only admin (edits switched off) still runs the deployment.
    expect(adminRights(principalOf({ user: "ana", roles: ["admin"], usage: true, readOnly: "edits are off" }))).toMatchObject({ administer: true, users: true });
    expect(adminRights(principalOf({ user: "ana", usage: true }))).toMatchObject({ administer: false, users: false });
  });

  it("follow the deployment's admins rule, which alone gives the admin role; absent, a role named admin, as before", () => {
    const rule = { editors: [], maintainers: [], admins: ["role:Lenspack admin", "ops-lead"] };
    // The rule's role or user name gives it, whatever else they hold.
    expect(adminRights(principalOf({ user: "kemi", roles: ["Gamma", "Lenspack admin"] }, rule)).administer).toBe(true);
    expect(adminRights(principalOf({ user: "ops-lead" }, rule)).administer).toBe(true);
    // A role the host happens to call "admin" counts only when the rule names it.
    expect(principalOf({ user: "tunde", roles: ["Admin", "admin"] }, rule)).toMatchObject({ roles: ["Admin"] });
    expect(adminRights(principalOf({ user: "tunde", roles: ["Admin", "admin"] }, rule)).administer).toBe(false);
    // Absent, a role named admin, as every sign-in had before the rule.
    expect(adminRights(principalOf({ user: "ana", roles: ["admin"] }, { editors: [], maintainers: [] })).administer).toBe(true);
    expect(adminRights(principalOf({ user: "ana", roles: ["Admin"] }, { editors: [], maintainers: [] })).administer).toBe(false);
    // An empty rule: nobody.
    expect(adminRights(principalOf({ user: "ana", roles: ["admin"] }, { editors: [], maintainers: [], admins: [] })).administer).toBe(false);
    // The admin role adds nothing else: no edit, no data the host kept.
    const kemi = principalOf({ user: "kemi", roles: ["Gamma", "Lenspack admin"], hiddenEntities: ["stock"], scope: [north] }, rule);
    expect(kemi).toMatchObject({ edit: false, usage: false, hiddenEntities: ["stock"], scope: [north] });
    expect(kemi.maintain).toBeUndefined();
    // Settled once, it stays settled: again under the same rule, and under none (as recordRights reads it).
    expect(principalOf(kemi, rule)).toEqual(kemi);
    expect(principalOf(kemi)).toEqual(kemi);
    expect(recordRights(kemi).settings).toBe(true);
  });
});

describe("who may use the assistant", () => {
  it("is everyone signed in without a users rule; with one, its roles and users, and admins always", () => {
    const none = { editors: [], maintainers: [] };
    expect(mayUse(principalOf({ user: "ana" }, none))).toBe(true);
    expect(principalOf({ user: "ana" }, none)).not.toHaveProperty("uses");
    const rule = { editors: ["*"], maintainers: [], users: ["role:Lenspack user", "kofi"], admins: ["role:Lenspack admin"] };
    expect(mayUse(principalOf({ user: "ana", roles: ["Gamma"] }, rule))).toBe(false);
    expect(mayUse(principalOf({ user: "bo", roles: ["Gamma", "Lenspack user"] }, rule))).toBe(true);
    expect(mayUse(principalOf({ user: "kofi" }, rule))).toBe(true);
    expect(mayUse(principalOf({ user: "kemi", roles: ["Lenspack admin"] }, rule))).toBe(true);
    // An empty rule: nobody but admins.
    expect(mayUse(principalOf({ user: "bo", roles: ["Lenspack user"] }, { ...rule, users: [] }))).toBe(false);
    // Settled no stays no, under the same rule and under none.
    const ana = principalOf({ user: "ana", roles: ["Gamma"] }, rule);
    expect(principalOf(ana, rule)).toEqual(ana);
    expect(mayUse(principalOf(ana))).toBe(false);
  });
});

describe("answerView", () => {
  it("shows the SQL and definitions unless the deployment or the caller's view takes them away; never adds", () => {
    const open = { hidden: new Set<string>() };
    const hiding = { hidden: new Set(["delivered_by"]) };
    expect(answerView(open)).toEqual({ sql: true, definitions: true });
    expect(answerView(open, { sql: false })).toEqual({ sql: false, definitions: true });
    expect(answerView(open, { on: false })).toBeNull();
    expect(answerView(hiding)).toEqual({ sql: false, definitions: false });
    expect(answerView(hiding, { on: true, sql: true })).toEqual({ sql: false, definitions: false });
  });
});

describe("who is an admin: the access modes, alone and combined", () => {
  // Superset's rights as the host gives them: Superset's Admin role holds Lenspack's admin role (the default rule).
  const host = { editors: [], maintainers: [], admins: ["role:Admin"], usage: ["role:Admin"] };
  const supersetAdmin = { user: "ana", userId: 1, roles: ["Admin"] };
  const gamma = { user: "bea", userId: 7, roles: ["Gamma"] };
  type Access = Parameters<typeof rightsUnder>[0];
  const access = (modes: Access["modes"], more: Partial<Access> = {}): Access => ({ modes, roles: host.admins, owners: [], granted: [], passwords: [], ...more });
  const settle = (who: { user: string; userId?: number; roles: string[] }, a: Access) => principalOf(who, rightsUnder(a, host));

  it("reads the modes, the environment winning, superset-role by default; unknown modes and refused pairs are errors", () => {
    expect(adminAccessModesFrom(undefined)).toEqual(["superset-role"]);
    expect(adminAccessModesFrom("superset-users")).toEqual(["superset-users"]);
    expect(adminAccessModesFrom("superset-role", " Password ")).toEqual(["password"]);
    expect(adminAccessModesFrom("password", "  ")).toEqual(["password"]);
    // Combined: comma, plus or space; any order; repeats ignored; always in the same order.
    expect(adminAccessModesFrom("password, superset-role")).toEqual(["superset-role", "password"]);
    expect(adminAccessModesFrom(["superset-users", "password", "password"])).toEqual(["superset-users", "password"]);
    expect(() => adminAccessModesFrom("anyone")).toThrow(/superset-role, superset-users and password/);
    expect(() => adminAccessModesFrom("superset-role,superset-users")).toThrow(/can't combine superset-role with superset-users/);
    expect(() => adminAccessModesFrom(" , ")).toThrow(/names no mode/);
    expect(adminAccessModeFrom("password,superset-role")).toBe("superset-role");
  });

  it("reads user lists: names and id:<n>, trimmed, no repeats; roles, sign-in names and bad ids refused", () => {
    expect(adminUsersFrom("alice, bob ,,id:12,alice")).toEqual(["alice", "bob", "id:12"]);
    expect(adminUsersFrom(["alice", 12])).toEqual(["alice", "12"]);
    expect(adminUsersFrom(undefined)).toEqual([]);
    expect(() => adminUsersFrom("role:Admin")).toThrow(/roles grant nothing/);
    expect(() => adminUsersFrom("admin:ops")).toThrow(/admin sign-in's own/);
    expect(() => adminUsersFrom("id:twelve")).toThrow(/not a user id/);
    expect(["ops", "vendor.lead", "a-1_b"].every(passwordNameOk)).toBe(true);
    expect(["", "-x", "a b", "a:b", "x".repeat(41)].some(passwordNameOk)).toBe(false);
  });

  it("matches a name exactly, an id by the host's user id, a role by roles", () => {
    expect(matchesEntry({ user: "alice" }, "alice")).toBe(true);
    expect(matchesEntry({ user: "Alice" }, "alice")).toBe(false);
    expect(matchesEntry({ user: "renamed", userId: 12 }, "id:12")).toBe(true);
    expect(matchesEntry({ user: "id:12" }, "id:12")).toBe(false);
    expect(matchesEntry({ user: "x" }, "role:Admin", ["Admin"])).toBe(true);
  });

  it("superset-role: Superset roles grant admin, as before, and say which role", () => {
    const a = access(["superset-role"]);
    expect(adminRights(settle(supersetAdmin, a), a)).toEqual({ administer: true, users: true, owner: false, via: "role", detail: "Admin" });
    expect(adminRights(settle(gamma, a), a).administer).toBe(false);
    // The same answer without the mode, from the role principalOf settled.
    expect(adminRights(settle(supersetAdmin, a)).administer).toBe(true);
  });

  it("superset-role: a Superset Admin who gives themselves the role is an admin (the mode can't stop it; the roster shows it)", () => {
    const dedicated = { ...host, admins: ["role:Lenspack admin"], usage: ["role:Lenspack admin"] };
    const a = { ...access(["superset-role"]), roles: dedicated.admins };
    const before = principalOf(supersetAdmin, rightsUnder(a, dedicated));
    expect(adminRights(before, a).administer).toBe(false);
    const after = principalOf({ ...supersetAdmin, roles: ["Admin", "Lenspack admin"] }, rightsUnder(a, dedicated));
    expect(adminRights(after, a)).toMatchObject({ administer: true, via: "role", detail: "Lenspack admin" });
    // Under superset-users the same person, with the same roles, is refused.
    const named = access(["superset-users"], { owners: ["olga"] });
    expect(adminRights(principalOf({ ...supersetAdmin, roles: ["Admin", "Lenspack admin"] }, rightsUnder(named, dedicated)), named).administer).toBe(false);
  });

  it("superset-users: a Superset Admin who is not named is refused", () => {
    const a = access(["superset-users"], { owners: ["olga"] });
    const ana = settle(supersetAdmin, a);
    expect(ana.roles).not.toContain(ADMIN_ROLE);
    expect(adminRights(ana, a)).toEqual({ administer: false, users: false, owner: false });
    expect(adminRights(ana).administer).toBe(false);
    // Using the assistant is a separate rule, and unchanged.
    expect(mayUse(ana)).toBe(true);
  });

  it("superset-users: owners administer and may grant; granted users administer and may not", () => {
    const a = access(["superset-users"], { owners: ["olga", "id:42"], granted: ["bea"] });
    const olga = settle({ user: "olga", roles: ["Gamma"] }, a);
    expect(adminRights(olga, a)).toEqual({ administer: true, users: true, owner: true, via: "owner" });
    const byId = settle({ user: "renamed-later", userId: 42, roles: [] }, a);
    expect(adminRights(byId, a).owner).toBe(true);
    const bea = settle(gamma, a);
    expect(adminRights(bea, a)).toEqual({ administer: true, users: true, owner: false, via: "grant" });
    expect(adminRights(bea).administer).toBe(true);
  });

  it("superset-users with no owners: nobody is an admin, grants included (fails closed)", () => {
    const a = access(["superset-users"], { granted: ["bea"] });
    expect(adminRights(settle(gamma, a), a).administer).toBe(false);
    expect(adminRights(settle(gamma, a)).administer).toBe(false);
    expect(adminRights(settle(supersetAdmin, a), a).administer).toBe(false);
  });

  it("password: no Superset user is an admin; a named password admin is, while the name is on the list", () => {
    const a = access(["password"], { passwords: ["ops", "password"] });
    expect(adminRights(settle(supersetAdmin, a), a).administer).toBe(false);
    expect(adminRights(settle(supersetAdmin, a)).administer).toBe(false);
    expect(adminRights(passwordAdmin("ops"), a)).toEqual({ administer: true, users: true, owner: true, via: "password", detail: "ops" });
    expect(passwordAdmin("ops")).toMatchObject({ user: "admin:ops", edit: false });
    // The unnamed password (LENSPACK_ADMIN_PASSWORD alone) is "admin:password".
    expect(adminRights(passwordAdmin(), a)).toMatchObject({ administer: true, detail: "password" });
    expect(passwordAdmin().user).toBe(PASSWORD_ADMIN);
    // A name taken off the list (and the server restarted) lets nobody in, even with a session made before.
    expect(adminRights(passwordAdmin("vendor"), a).administer).toBe(false);
  });

  it("no host user passes for a password admin, by name or by role", () => {
    const a = access(["superset-role", "password"], { passwords: ["ops"] });
    // Named like one, with Superset's Admin role: still nobody, so the audit log never shows a look-alike.
    expect(adminRights(settle({ user: "admin:ops", roles: ["Admin"] }, a), a).administer).toBe(false);
    expect(adminRights(settle({ user: PASSWORD_ADMIN, roles: ["Admin"] }, a), a).administer).toBe(false);
    // The sign-in's mark can't come from a host: principalOf takes it off.
    expect(principalOf({ user: "admin:ops", roles: [PASSWORD_ROLE, "Admin"] }, rightsUnder(a, host)).roles).not.toContain(PASSWORD_ROLE);
    expect(principalOf({ user: PASSWORD_ADMIN, roles: [] }, PASSWORD_ADMIN_RIGHTS).roles).toEqual([ADMIN_ROLE]);
  });

  it("superset-role,password: the role for people with Superset accounts, named passwords for people without", () => {
    const a = access(["superset-role", "password"], { passwords: ["vendor"] });
    expect(adminRights(settle(supersetAdmin, a), a)).toMatchObject({ administer: true, via: "role" });
    expect(adminRights(passwordAdmin("vendor"), a)).toMatchObject({ administer: true, via: "password", detail: "vendor" });
    expect(adminRights(settle(gamma, a), a).administer).toBe(false);
  });

  it("superset-users,password: owners and their grants, and named passwords to break the glass", () => {
    const a = access(["superset-users", "password"], { owners: ["olga"], granted: ["bea"], passwords: ["breakglass"] });
    expect(adminRights(settle(supersetAdmin, a), a).administer).toBe(false);
    expect(adminRights(settle({ user: "olga", roles: [] }, a), a)).toMatchObject({ administer: true, owner: true });
    expect(adminRights(settle(gamma, a), a)).toMatchObject({ administer: true, owner: false, via: "grant" });
    // A password admin may grant too: the way back in when every owner is locked out.
    expect(adminRights(passwordAdmin("breakglass"), a)).toMatchObject({ administer: true, owner: true, via: "password" });
    // Without the password mode, the same session lets nobody in.
    expect(adminRights(passwordAdmin("breakglass"), access(["superset-users"], { owners: ["olga"] })).administer).toBe(false);
  });

  it("the menu hint names what makes an admin under each mode, and nothing for passwords", () => {
    // superset-role: the role names, without their prefix; "*" means everyone.
    expect(adminMenuHint(access(["superset-role"], { roles: ["role:Lenspack admin"] }))).toEqual({ roles: ["Lenspack admin"], users: [], everyone: false });
    expect(adminMenuHint(access(["superset-role"], { roles: ["*"] }))).toMatchObject({ everyone: true });
    // superset-users: the owners and the granted users, never a role (not even Superset's Admin).
    expect(adminMenuHint(access(["superset-users"], { owners: ["olga", "id:12"], granted: ["bea", "olga"] }))).toEqual({ roles: [], users: ["olga", "id:12", "bea"], everyone: false });
    // With no owner, the grants count for nothing, as in rightsUnder.
    expect(adminMenuHint(access(["superset-users"], { granted: ["bea"] })).users).toEqual([]);
    // password alone: nobody from the host; combined, the other mode's names.
    expect(adminMenuHint(access(["password"], { passwords: ["ops"] }))).toEqual({ roles: [], users: [], everyone: false });
    expect(adminMenuHint(access(["superset-role", "password"], { roles: ["role:Lenspack admin"], passwords: ["ops"] })).roles).toEqual(["Lenspack admin"]);
  });
});

describe("admin API keys: the master override", () => {
  const host = { editors: [], maintainers: [], admins: ["role:Admin"], usage: ["role:Admin"] };
  type Access = Parameters<typeof rightsUnder>[0];
  const access = (modes: Access["modes"], more: Partial<Access> = {}): Access => ({ modes, roles: host.admins, owners: [], granted: [], passwords: [], apiKeys: ["ci"], ...more });

  it("is api:<name>, an admin with the usage right, and never a user of the assistant", () => {
    const k = apiKeyAdmin("ci");
    expect(k).toMatchObject({ user: "api:ci", edit: false, usage: true, uses: false });
    expect(k.roles).toEqual([ADMIN_ROLE, API_KEY_ROLE]);
    expect(viaApiKey(k)).toBe(true);
    expect(mayUse(k)).toBe(false);
    // No data rights: it maintains and edits nothing, and settling it again changes nothing but the mark.
    expect(k.maintain).toBeUndefined();
    expect(recordRights(k)).toEqual({ settings: true, telemetry: true, usernames: true, audio: true });
    expect(apiKeyNameOk("ci-deploy_2")).toBe(true);
    expect(apiKeyNameOk("a b")).toBe(false);
  });

  it("administers in every admin access mode, and may grant admins, while its name is still set", () => {
    for (const modes of [["superset-role"], ["superset-users"], ["password"], ["superset-role", "password"], ["superset-users", "password"]] as Access["modes"][]) {
      expect([modes.join(","), adminRights(apiKeyAdmin("ci"), access(modes))]).toEqual([modes.join(","), { administer: true, users: true, owner: true, via: "api-key", detail: "ci" }]);
    }
    // Even under superset-users with no owner (where nobody else administers), the key does: it is the way in.
    expect(adminRights(apiKeyAdmin("ci"), access(["superset-users"], { owners: [] })).administer).toBe(true);
    // A key removed from the deployment administers nothing, nor does one when no key is set.
    expect(adminRights(apiKeyAdmin("old"), access(["superset-role"])).administer).toBe(false);
    expect(adminRights(apiKeyAdmin("ci"), access(["superset-role"], { apiKeys: undefined })).administer).toBe(false);
    // Without the deployment's access, the admin role decides, as for every settled caller.
    expect(adminRights(apiKeyAdmin("ci"))).toMatchObject({ administer: true, via: "api-key" });
  });

  it("can't be claimed by a host user: not by name, not by the mark, not as a grant", () => {
    // A Superset user named api:ci holding the mark and Superset's Admin role: principalOf strips the mark.
    const claimed = principalOf({ user: "api:ci", roles: ["Admin", API_KEY_ROLE] }, host);
    expect(claimed.roles).not.toContain(API_KEY_ROLE);
    expect(viaApiKey(claimed)).toBe(false);
    expect(adminRights(claimed, access(["superset-role"])).administer).toBe(false);
    expect(adminRights(claimed, access(["superset-users"], { owners: ["api:ci"] })).administer).toBe(false);
    expect(() => adminUsersFrom(["api:ci"])).toThrow(/admin API keys' own/);
  });
});

describe("who may use the assistant: the user-access modes", () => {
  const roles = ["role:Field"];
  const gamma = { user: "bea", userId: 7, roles: ["Gamma"] };
  const field = { user: "fola", roles: ["Field"] };
  const access = (modes: string, granted: string[] = [], seeded: string[] = []) => ({ modes: userAccessModesFrom(modes), granted, seeded });

  it("reads one mode or a combination, the environment winning; superset-role by default; unknown ones refused", () => {
    expect(userAccessModesFrom(undefined)).toEqual(["superset-role"]);
    expect(userAccessModesFrom("superset-role, granted")).toEqual(["superset-role", "granted"]);
    expect(userAccessModesFrom("superset-role+granted")).toEqual(["superset-role", "granted"]);
    expect(userAccessModesFrom(["granted"])).toEqual(["granted"]);
    expect(userAccessModesFrom("granted", "everyone")).toEqual(["everyone"]);
    expect(() => userAccessModesFrom("friends")).toThrow(/superset-role, granted and everyone/);
    expect(() => userAccessModesFrom(",")).toThrow(/names no mode/);
  });

  it("superset-role: the roles named, or everyone when none is (as before)", () => {
    expect(mayUseUnder(gamma, access("superset-role"), undefined)).toBe(true);
    expect(mayUseUnder(gamma, access("superset-role"), roles)).toBe(false);
    expect(mayUseUnder(field, access("superset-role"), roles)).toBe(true);
  });

  it("granted: only people granted or seeded, by name or id; none means nobody but admins", () => {
    expect(mayUseUnder(gamma, access("granted"), roles)).toBe(false);
    expect(mayUseUnder(gamma, access("granted", ["bea"]), roles)).toBe(true);
    expect(mayUseUnder(gamma, access("granted", [], ["id:7"]), roles)).toBe(true);
    expect(mayUseUnder(field, access("granted", ["bea"]), roles)).toBe(false);
    expect(mayUseUnder(gamma, access("granted"), undefined, true)).toBe(true);
    expect(usersUnder(access("granted"), undefined)).toEqual([]);
  });

  it("superset-role,granted: either one lets a person in; no role named adds nobody", () => {
    const both = access("superset-role,granted", ["bea"]);
    expect(mayUseUnder(gamma, both, roles)).toBe(true);
    expect(mayUseUnder(field, both, roles)).toBe(true);
    expect(mayUseUnder({ user: "cid", roles: ["Gamma"] }, both, roles)).toBe(false);
    expect(mayUseUnder({ user: "cid", roles: ["Gamma"] }, both, undefined)).toBe(false);
  });

  it("everyone: everyone signed in, whatever else is named", () => {
    expect(mayUseUnder(gamma, access("everyone,granted"), roles)).toBe(true);
    expect(usersUnder(access("everyone"), roles)).toBeUndefined();
  });

  it("settles the same answer through principalOf, admins always in", () => {
    const a = access("granted", ["bea"]);
    const rights = (users: string[] | undefined) => ({ editors: [], maintainers: [], admins: ["role:Admin"], ...(users ? { users } : {}) });
    expect(mayUse(principalOf(gamma, rights(usersUnder(a, roles))))).toBe(true);
    expect(mayUse(principalOf(field, rights(usersUnder(a, roles))))).toBe(false);
    expect(mayUse(principalOf({ user: "ana", roles: ["Admin"] }, rights(usersUnder(a, roles))))).toBe(true);
  });
});

describe("where the admin pages are (admin surfaces)", () => {
  it("reads the surface from config or the environment, the environment winning; split when absent", () => {
    expect(adminSurfaceFrom(undefined)).toBe("split");
    expect(adminSurfaceFrom("superset")).toBe("superset");
    expect(adminSurfaceFrom("superset", " Separate ")).toBe("separate");
    expect(adminSurfaceFrom("separate", "")).toBe("separate");
  });
  it("refuses a surface it doesn't know, naming the allowed ones", () => {
    expect(() => adminSurfaceFrom("both")).toThrow(/split, superset or separate/);
    expect(() => adminSurfaceFrom(undefined, "panel")).toThrow(/not "panel"/);
  });
  it("says what each page shows on each surface", () => {
    expect(surfacePlan("split", "superset-role")).toEqual({ surface: "split", hostPage: "host", panel: "lenspack" });
    expect(surfacePlan("superset", "superset-users")).toEqual({ surface: "superset", hostPage: "all", panel: "none" });
    expect(surfacePlan("separate", "superset-role")).toEqual({ surface: "separate", hostPage: "link", panel: "all" });
  });
  it("puts the password mode on a page of its own, whatever surface was asked, and says it did", () => {
    expect(surfacePlan("superset", "password")).toEqual({ surface: "separate", asked: "superset", hostPage: "link", panel: "all" });
    expect(surfacePlan("separate", "password")).toEqual({ surface: "separate", hostPage: "link", panel: "all" });
    // Combined with a host mode, the host's admins get the surface asked for; password admins use their own pages.
    expect(surfacePlan("superset", ["superset-role", "password"])).toEqual({ surface: "superset", hostPage: "all", panel: "none" });
    expect(surfacePlan("split", ["superset-users", "password"])).toEqual({ surface: "split", hostPage: "host", panel: "lenspack" });
    expect(surfacePlan("superset", ["password"])).toMatchObject({ surface: "separate", asked: "superset" });
  });
});
