// Several packs on one Superset (superset.yaml `packs:`): each names its datasets, the dashboards it serves, its own row
// scope and overlay, and optional access rules in the shared rule format (@lenspack/policy pack-rules.ts). A dashboard
// belongs to at most one pack, so the dashboard a question is asked on picks the pack. The single-pack config
// (top-level datasets, scope, dashboards, overlay) is read as a deployment with one pack, and runs as before.
//
// A pack may take its words from a shared template or another pack (extends:): instructions, labels, hints, measures,
// examples and the rest of an overlay, over its own datasets (the same column names), so many packs alike in all but
// their data and their people are written once. What the pack itself says wins.
//
// A pack may also set its own language (language: { default, board, titles }), over the deployment's on its dashboards.
// It is not words: a template can't set it, and a pack never takes it from what it extends. Whether its languages are
// among those the deployment offers is checked where the offer is known (@lenspack/serve adminSettings).
//
// This file reads the config and answers "which pack is this board in"; who may open a pack, and what of it they see,
// is policy's (decide()), and Superset's own dataset rights, row-level security and dashboard rights still apply under
// every rule.

import type { Board, BoardStore, ScopeClause } from "@lenspack/core";
import { type PackRule, packRuleSchema } from "@lenspack/policy";
import { LANGUAGES, OFFERABLE, type PackLanguage } from "@lenspack/serve";

import type { Overlay } from "./catalogue";
import { dashboardBoard } from "./dashboard-scope";

/** One pack as the config describes it, before it is built from Superset's datasets. */
export type PackSpec = {
  /** The pack's name in the API (/api/<name>/…). Null for the single-pack config, whose name comes from its overlay. */
  name: string | null;
  datasets: (number | string)[];
  /** The pack's own row scope (packs: only; the single-pack config's is the deployment's, in the boundary). */
  scope: ScopeClause[];
  overlay: Overlay;
  /** The overlay as the file writes it (env: references kept), for the export. */
  raw: Overlay;
  /** The dashboards this pack serves, by Superset id. */
  dashboards: number[];
  /** Who may open the pack and what of it they see; absent, everyone Superset lets in. */
  access?: PackRule[];
  /** The template or pack whose words this pack takes (its overlay, under the pack's own). */
  extends?: string;
  /** The pack's own language on its dashboards, over the deployment's; never taken from what it extends. */
  language?: PackLanguage;
};

const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const PACK_KEYS = ["name", "extends", "datasets", "dashboards", "scope", "overlay", "access", "language"];
/** Overlay parts merged entry by entry when a pack extends another: the pack's own entry for a key wins. */
const BY_KEY = ["entities", "hints", "labels", "hierarchies", "geo"] as const;

/**
 * One overlay over another (extends:): a part the pack sets replaces the base's, except labels, hints, entities,
 * hierarchies and geo, merged entry by entry, and exclusions, which add up (a pack never uses less than its base
 * leaves out).
 */
export function overlayOver(base: Overlay, own: Overlay): Overlay {
  const out: Overlay = { ...base, ...own };
  for (const k of BY_KEY) if (base[k] || own[k]) (out as Record<string, unknown>)[k] = { ...(base[k] ?? {}), ...(own[k] ?? {}) };
  if (base.exclude || own.exclude) {
    const union = <T>(a?: T[], b?: T[]) => (a || b ? [...new Set([...(a ?? []), ...(b ?? [])])] : undefined);
    const columns = union(base.exclude?.columns, own.exclude?.columns);
    const datasets = union(base.exclude?.datasets, own.exclude?.datasets);
    out.exclude = { ...(columns ? { columns } : {}), ...(datasets ? { datasets } : {}) };
  }
  return out;
}
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * The packs a superset.yaml describes. Without `packs:`, one pack from the top-level datasets, overlay and dashboards,
 * exactly as before. With `packs:`, each entry is checked here, and a mistake stops the start: a dashboard in two
 * packs, a name used twice, a top-level setting that now belongs to a pack, an access rule that can't apply in
 * Superset.
 */
export function packSpecsFrom(config: Record<string, unknown>, raw: Record<string, unknown> | null, dashboards: number[], env: Record<string, string | undefined> = {}): { specs: PackSpec[]; several: boolean } {
  const given = config.packs;
  if (given === undefined || given === null) {
    if (config.templates !== undefined && config.templates !== null) throw new Error("templates are shared by the packs listed under packs:; with one pack, write its words in overlay");
    return {
      several: false,
      specs: [{ name: null, datasets: (config.datasets as (number | string)[]) ?? [], scope: [], overlay: (config.overlay as Overlay) ?? {}, raw: ((raw?.overlay as Overlay | undefined) ?? {}) as Overlay, dashboards }],
    };
  }
  if (!Array.isArray(given) || !given.length) throw new Error("packs must be a list of packs, each like { name: sales, datasets: [12], dashboards: [25] }");
  // What a pack now says for itself can't also be said for the whole deployment.
  for (const k of ["datasets", "scope", "dashboards"]) if (config[k] !== undefined && config[k] !== null) throw new Error(`with packs:, ${k} belongs to each pack, not to the top level`);
  if (env.LENSPACK_DASHBOARDS?.trim()) throw new Error("with packs:, each pack lists its dashboards; LENSPACK_DASHBOARDS can't be used");
  const scopeSetting = (env.LENSPACK_DASHBOARD_SCOPE?.trim() || (config.dashboardScope as string | undefined)) ?? "listed";
  if (scopeSetting !== "listed") throw new Error(`with packs:, the assistant works on the dashboards the packs list (dashboardScope: listed), not "${scopeSetting}"`);
  if (config.overlay !== undefined && config.overlay !== null) {
    if (!isMap(config.overlay) || Object.keys(config.overlay).some((k) => k !== "panel")) throw new Error("with packs:, each pack has its own overlay; the top-level overlay may only set panel (how the chat opens, for the whole deployment)");
  }
  const templates = templatesFrom(config.templates, raw?.templates);
  const rawPacks = Array.isArray(raw?.packs) ? (raw!.packs as unknown[]) : [];
  const names = new Set<string>();
  const owner = new Map<number, string>();
  const specs = given.map((p, i): PackSpec => {
    const at = `packs[${i}]`;
    if (!isMap(p)) throw new Error(`${at} must be a map, like { name: sales, datasets: [12], dashboards: [25] }`);
    for (const k of Object.keys(p)) if (!PACK_KEYS.includes(k)) throw new Error(`${at}.${k} is not a setting of a pack (${PACK_KEYS.join(", ")})`);
    const name = p.name;
    if (typeof name !== "string" || !NAME.test(name)) throw new Error(`${at}.name must be a short name in lowercase letters, digits and _, starting with a letter (like sales), not ${JSON.stringify(name)}`);
    if (names.has(name)) throw new Error(`${at}.name: two packs are named "${name}"`);
    names.add(name);
    const where = `pack "${name}"`;
    if (!Array.isArray(p.datasets) || !p.datasets.length || p.datasets.some((d) => !(typeof d === "string" && d.trim()) && !(Number.isSafeInteger(d) && (d as number) > 0))) throw new Error(`${where}: datasets must be a list of Superset dataset ids or table names`);
    const ids = p.dashboards === undefined || p.dashboards === null ? [] : p.dashboards;
    if (!Array.isArray(ids) || !ids.length || ids.some((d) => !Number.isSafeInteger(d) || (d as number) <= 0)) throw new Error(`${where}: dashboards must be a list of Superset dashboard ids, like [25, 31]: the dashboards a question is asked on pick the pack, so a pack without any can't be asked anything`);
    for (const d of ids as number[]) {
      const other = owner.get(d);
      if (other !== undefined && other !== name) throw new Error(`dashboard ${d} is in two packs ("${other}" and "${name}"): a dashboard belongs to at most one pack, as it picks the pack its questions are asked of`);
      owner.set(d, name);
    }
    if (p.scope !== undefined && p.scope !== null && !Array.isArray(p.scope)) throw new Error(`${where}: scope must be a list of filters, like [{ dimension: campaign, op: eq, value: 2026-spring }]`);
    if (p.overlay !== undefined && p.overlay !== null && !isMap(p.overlay)) throw new Error(`${where}: overlay must be a map`);
    const overlay = { ...((p.overlay as Overlay | undefined) ?? {}) };
    if (overlay.pack !== undefined && overlay.pack !== name) throw new Error(`${where}: overlay.pack is "${String(overlay.pack)}"; the pack's name is its name: leave overlay.pack out`);
    if (overlay.panel !== undefined) throw new Error(`${where}: panel is for the whole deployment; set it as overlay: { panel: ${String(overlay.panel)} } at the top level`);
    if ((overlay as Record<string, unknown>).language !== undefined) throw new Error(`${where}: language is set on the pack, beside its overlay (packs[].language: { default, board }), not inside it`);
    const rawOverlay = { ...(((rawPacks[i] as Record<string, unknown> | undefined)?.overlay as Overlay | undefined) ?? {}) };
    if (p.extends !== undefined && p.extends !== null && (typeof p.extends !== "string" || !p.extends)) throw new Error(`${where}: extends names a template or another pack, like extends: nets`);
    return {
      name,
      ...(typeof p.extends === "string" ? { extends: p.extends } : {}),
      datasets: p.datasets as (number | string)[],
      scope: (p.scope as ScopeClause[] | undefined) ?? [],
      overlay: { ...overlay, pack: name },
      raw: { ...rawOverlay, pack: name },
      dashboards: [...new Set(ids as number[])],
      ...(p.access !== undefined && p.access !== null ? { access: accessRules(p.access, where) } : {}),
      ...(p.language !== undefined && p.language !== null ? { language: packLanguage(p.language, where) } : {}),
    };
  });
  return { specs: specs.map((spec) => extended(spec, specs, templates)), several: true };
}

type Template = { overlay: Overlay; raw: Overlay };

/** templates: a map of names to overlays, the words packs share (extends:). */
function templatesFrom(given: unknown, raw: unknown): Map<string, Template> {
  if (given === undefined || given === null) return new Map();
  if (!isMap(given)) throw new Error("templates must be a map of names to overlays, like templates: { campaign: { instructions: …, labels: … } }");
  const rawMap = isMap(raw) ? raw : {};
  return new Map(
    Object.entries(given).map(([name, o]) => {
      if (!NAME.test(name)) throw new Error(`templates: "${name}" must be a short name in lowercase letters, digits and _, starting with a letter`);
      if (!isMap(o)) throw new Error(`templates.${name} must be an overlay (a map, like { instructions: …, labels: … })`);
      for (const k of ["pack", "panel"]) if (o[k] !== undefined) throw new Error(`templates.${name}: ${k} can't be set in a template (${k === "pack" ? "each pack is named by its name" : "panel is for the whole deployment"})`);
      if (o.language !== undefined) throw new Error(`templates.${name}: language can't be set in a template (a template holds words); set it on each pack, as packs[].language`);
      return [name, { overlay: o as Overlay, raw: (isMap(rawMap[name]) ? rawMap[name] : o) as Overlay }] as const;
    }),
  );
}

/** A pack with the words of what it extends under its own, through any chain; a loop or an unknown name stops the start. */
function extended(spec: PackSpec, all: readonly PackSpec[], templates: Map<string, Template>): PackSpec {
  const chain: string[] = [spec.name!];
  let overlay: Overlay = {};
  let raw: Overlay = {};
  const bases: Template[] = [];
  let next = spec.extends;
  while (next) {
    if (chain.includes(next)) throw new Error(`pack "${spec.name}": extends goes round in a loop (${[...chain, next].join(" → ")})`);
    chain.push(next);
    const pack = all.find((p) => p.name === next);
    const template = templates.get(next);
    if (pack && template) throw new Error(`"${next}" is both a pack and a template: give one another name`);
    if (template) {
      bases.unshift(template);
      break;
    }
    if (!pack) throw new Error(`pack "${spec.name}": extends "${next}", which is neither a template nor a pack (${[...templates.keys(), ...all.map((p) => p.name)].join(", ")})`);
    // `all` is the packs as written, so this is the base pack's own words; what it extends is added on the next round.
    const { pack: _n, ...own } = pack.overlay;
    const { pack: _r, ...ownRaw } = pack.raw;
    bases.unshift({ overlay: own, raw: ownRaw });
    next = pack.extends;
  }
  if (!bases.length) return spec;
  for (const b of bases) {
    overlay = overlayOver(overlay, b.overlay);
    raw = overlayOver(raw, b.raw);
  }
  return { ...spec, overlay: overlayOver(overlay, spec.overlay), raw: overlayOver(raw, spec.raw) };
}

const LANGUAGE_KEYS = ["default", "board", "titles"];
/**
 * A pack's own language, checked for what it is: default (auto or a language), board (a language), titles (board or
 * speaker). Whether its languages are offered is checked with the deployment's offer (adminSettings).
 */
function packLanguage(given: unknown, where: string): PackLanguage {
  if (!isMap(given)) throw new Error(`${where}: language must be a map, like language: { default: en, board: en }`);
  for (const k of Object.keys(given)) if (!LANGUAGE_KEYS.includes(k)) throw new Error(`${where}: language.${k} is not a setting of a pack's language (${LANGUAGE_KEYS.join(", ")}); the languages offered are the deployment's (language.offer)`);
  const out: PackLanguage = {};
  if (given.default !== undefined && given.default !== null) {
    if (!LANGUAGES.includes(given.default as never)) throw new Error(`${where}: language.default must be one of ${LANGUAGES.join(", ")}, not ${JSON.stringify(given.default)}`);
    out.default = given.default as string;
  }
  if (given.board !== undefined && given.board !== null) {
    if (!OFFERABLE.includes(given.board as never)) throw new Error(`${where}: language.board must be one of ${OFFERABLE.join(", ")}, not ${JSON.stringify(given.board)}`);
    out.board = given.board as string;
  }
  if (given.titles !== undefined && given.titles !== null) {
    if (given.titles !== "board" && given.titles !== "speaker") throw new Error(`${where}: language.titles must be board or speaker, not ${JSON.stringify(given.titles)}`);
    out.titles = given.titles;
  }
  return out;
}

/**
 * A pack's access rules, checked: the shared format, matching on Superset roles and users. Superset gives no identity
 * attributes yet, so a rule that needs one would match nobody: said at start instead.
 */
function accessRules(given: unknown, where: string): PackRule[] {
  if (!Array.isArray(given) || !given.length) throw new Error(`${where}: access must be a list of rules, like [{ match: { role: Gamma } }]`);
  return given.map((r, i) => {
    const parsed = packRuleSchema.safeParse(r);
    if (!parsed.success) throw new Error(`${where}: access[${i}]: ${parsed.error.issues.map((x) => `${x.path.join(".") || "(rule)"}: ${x.message}`).join("; ")}`);
    if (parsed.data.match?.attribute !== undefined) throw new Error(`${where}: access[${i}] matches an attribute, which Superset doesn't give the assistant yet: match a role or a user`);
    if ((parsed.data.scope ?? []).some((c) => JSON.stringify(c.value).includes("{attribute:"))) throw new Error(`${where}: access[${i}] fills a filter from an attribute, which Superset doesn't give the assistant yet: use {user}, or a fixed value`);
    return parsed.data;
  });
}

/** Which pack each listed dashboard serves, as boards. */
export const listedPacks = (specs: readonly PackSpec[]): Map<string, string> => new Map(specs.flatMap((s) => (s.name ? s.dashboards.map((d) => [dashboardBoard(d), s.name!] as const) : [])));

/**
 * The board store as one pack sees it, for a deployment with several: a board of another pack (or of none) is not
 * there. The boards themselves are kept once (supersetBoards), each read under the pack it belongs to.
 */
export function packView(inner: BoardStore, name: string): BoardStore {
  const mine = (b: Pick<Board, "pack"> | null): boolean => !!b && b.pack === name;
  const own = async (id: string) => mine(await inner.get(id));
  const absent = (id: string) => new Error(`no board ${id} in pack ${name}`);
  return {
    get: async (id) => {
      const b = await inner.get(id);
      return mine(b) ? b : null;
    },
    list: async () => (await inner.list()).filter((b) => b.pack === name),
    create: (input) => inner.create(input),
    async patch(input) {
      return (await own(input.id)) ? inner.patch(input) : { ok: false, error: `no board ${input.id}` };
    },
    ...(inner.admit ? { admit: async (id: string, ops: Parameters<NonNullable<BoardStore["admit"]>>[1], view?: Parameters<NonNullable<BoardStore["admit"]>>[2]) => ((await own(id)) ? inner.admit!(id, ops, view) : `no board ${id}`) } : {}),
    ...(inner.tabs ? { tabs: async (id: string) => ((await own(id)) ? inner.tabs!(id) : []) } : {}),
    ...(inner.unconnected ? { unconnected: async (id: string) => (await own(id)) && inner.unconnected!(id) } : {}),
    async replaceConfig(input) {
      if (!(await own(input.id))) throw absent(input.id);
      return inner.replaceConfig(input);
    },
    versions: async (id) => ((await own(id)) ? inner.versions(id) : []),
    revertTo: async (id, version) => ((await own(id)) ? inner.revertTo(id, version) : null),
    share: async (id, to) => ((await own(id)) ? inner.share(id, to) : null),
    // The boards are kept once for every pack, and so are the names that used them.
    noteUser: (user, tenant) => inner.noteUser(user, tenant),
    users: (tenant) => inner.users(tenant),
    async delete(id) {
      if (await own(id)) await inner.delete(id);
    },
  };
}
