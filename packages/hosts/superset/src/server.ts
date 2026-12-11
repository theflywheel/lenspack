// Lenspack over Superset: the chat beside a Superset dashboard (in an iframe),
// or floating on Superset's own pages (one script tag in Superset's
// tail_js_custom_extra.html). Superset is not forked; it is the record for
// boards and the engine for numbers, and its signed header says who is asking.
// The server itself is @lenspack/serve's runtime; this file adds what is
// Superset's: the pack from its datasets, boards kept in its dashboards, the
// overlay's pages and scripts, and the settings page's routes under /_superset.
//
//   lenspack superset --config superset.yaml

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type PersonalDashboard, type SavedLayout, type ScopeClause, memoryStore } from "@lenspack/core";
import { type EditScope, type TabActor, adminSurfaceFrom, boardRights, boardScopeFrom, boardScopeLine, boardsInScope, surfacePlan, decide, editScopeFacts, editScopeFrom, editScopeWarning, hiddenPersonalBoards, inBoardScope, personalLimitsFrom, principalOf, shownConfig } from "@lenspack/policy";
import { type AdminConfig, type Budget, NO_STORE, type Runtime, TYPES, accessRights, apiRoute, adminAccessSetup, adminRoutes, adminSettings, adminSignIn, json, packLayerStore, readJson as readJsonBody, presentedKey, asSettingsWriter, revisionTag, resolveSecrets, rotatingAudit, scriptJson, settingsGrants, settingsRoster, settingsStore, startRuntime, startingServer, usageReport, userAccessSetup } from "@lenspack/serve";
import { NOT_TURNED_ON_MESSAGE, type PackLayer, type PackRisk, applyPackLayer, type Principal, type QuerySafetyConfig, RUNTIME_CONFIG, type Rights, adminRights, mayUse, narrowRights, packRisks, recordRights } from "@lenspack/policy";
import { type Connector, guardedConnector, querySlots } from "@lenspack/engine";
import YAML from "yaml";

import { identityKeeper, identityKey, serviceAccount } from "./bootstrap";
import { type Binding, type Overlay, fetchDatasets, packScope } from "./catalogue";
import { supersetClient } from "./client";
import { SUPERSET_CAPABILITIES, supersetConnector } from "./connector";
import { OUT_OF_SCOPE_MESSAGE, dashboardBoard, dashboardLabel, dashboardScopeFrom, madeBoards } from "./dashboard-scope";
import { examplesByLanguage, examplesFor } from "./examples";
import { type HostPolicy, accessFallbackFrom, supersetPolicy, viewableDashboards } from "./access";
import { type CallerFacts, DEFAULT_SUPERSET_ADMINS, type Identity, callerOf, canEdit, editPolicyFrom, hostPolicyFrom, identityOf, pathRefusal, roleRulesFrom, rolesOf, signedBoard, signedClient, supersetAuth, supersetRights, userIdOf } from "./identity";
import { type LivePack, type PackRuntime, buildPack, packRuntime } from "./pack-runtime";
import { type DatasetShape, clauseText, scopeRowsWarnings } from "./pack-checks";
import { type PackSpec, listedPacks, packSpecsFrom, packView } from "./packs";
import { personalDashboards } from "./personal";
import { supersetQuerySafety } from "./query-safety";
import { datasetFacts, dryRun, dryRunText, exampleRefusals } from "./dry-run";
import { actorOf, personalRoutes } from "./personal-routes";
import { plainPath, requestPaths } from "./paths";
import { fileRecords } from "./records";
import { panelSetting, supersetSettingsRoutes, surfaceSetting } from "./runtime-settings";
import { boundarySetup } from "./boundary";
import { supersetBoards } from "./store";
import { startupWaits, untilItWorks } from "./startup";
import { supersetActions } from "./actions";
import { type TabRecord, type TabsConfig, type TabsSaved, reportsOnTab, supersetTabs, tabsConfigFrom, tabsLine, tabsSettingsChange } from "./tabs";
import { catalogueFrom } from "@lenspack/pack";
import { type BoardConfig, guardedStore } from "@lenspack/core";
import { defaultMapStyle, supersetVersion } from "./version";

/** How often Superset's datasets are looked at for changes since the pack was built (docs/hosts/superset/pack-runtime.md). */
const DRIFT_EVERY_MS = 10 * 60_000;

/** A dataset as a warning names it: `Superset dataset "orders" (11)`. */
const datasetName = (binding: Binding, entity: string) => {
  const d = binding.datasets.get(entity);
  return d ? `Superset dataset "${d.table}" (${d.id})` : `the dataset "${entity}"`;
};

/**
 * The columns a pack was built from, kept in a file for the next start: written whole (a temporary file renamed over
 * it), readable by the server's own user only. A file that can't be read is as if there were none.
 */
const rememberedShapes = (file: string) => ({
  read: (): DatasetShape[] | null => {
    try {
      const v = JSON.parse(readFileSync(file, "utf8")) as { datasets?: DatasetShape[] };
      return Array.isArray(v.datasets) ? v.datasets : null;
    } catch {
      return null;
    }
  },
  write: (datasets: DatasetShape[]) => {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), datasets }), { mode: 0o600 });
    renameSync(tmp, file);
  },
});

/**
 * superset.yaml. A string "env:NAME" anywhere reads that variable. The plumbing (superset.url, publicPath,
 * host, port, state, budget) may come from LENSPACK_* variables instead, so a deployment's file can be just
 * its datasets and overlay.
 */
export type SupersetConfig = AdminConfig & {
  superset?: {
    /** Where this server reaches Superset's API (in compose: http://superset:8088). Else LENSPACK_SUPERSET_URL. */
    url?: string;
    /** Where browsers reach Superset, when that differs from url (behind an ingress: https://superset.example.org). */
    publicUrl?: string;
    /** Superset's port as browsers see it, when publicUrl is not set (same host, another port). */
    publicPort?: number;
    /** Lenspack's own Superset account (default "lenspack"), made on first start from a one-time admin sign-in. */
    username?: string;
    /** An account you manage instead: its password's variable (default LENSPACK_SUPERSET_PASSWORD), or the password. */
    passwordEnv?: string;
    password?: string;
  };
  /**
   * Who may change dashboards through the chat (env LENSPACK_EDIT_POLICY wins): "superset" (default), whoever
   * Superset lets edit that dashboard (owner with can_write on Dashboard, or admin); "signed-in", anyone signed in.
   * Everyone who can view a dashboard may ask about it.
   */
  editPolicy?: "superset" | "signed-in";
  /**
   * Whose access narrows what each user sees (env LENSPACK_HOST_POLICY wins): "superset" (the default), the user's
   * own Superset dataset access and row-level security, failing closed; "off", only when chosen, Lenspack's service
   * account's, so anyone signed in reads every configured dataset in full (a warning says so at every start).
   * Needs lenspack_superset.py's /api/v1/lenspack/access for dataset access and templated clauses.
   */
  hostPolicy?: "superset" | "off";
  /**
   * With hostPolicy: superset, what happens when Superset answers 404 for the plugin's access route (env
   * LENSPACK_ACCESS_FALLBACK wins). "none" (the default): that request is refused, as for any failure to check access,
   * and the route is asked again on the next. "rls-only", only for a Superset that runs an old plugin without the
   * route: Superset's row-level security rules alone apply to that request, and every dataset counts as readable
   * (a warning says so at every start).
   */
  accessFallback?: "none" | "rls-only";
  /**
   * Who holds Lenspack's admin role (the settings, the admin panel, the audit log, the usage page), by Superset role
   * name: admins, default [Admin]; and who also sees user names there: usage, default the same roles as admins.
   * LENSPACK_ADMIN_ROLES and LENSPACK_USAGE_ROLES (comma-separated) win. Neither widens anyone's data access.
   */
  auth?: {
    admins?: string[];
    usage?: string[];
    users?: string[];
    /**
     * Who is an admin (docs/access/admin-access.md): "superset-role" (the default: the admins rule over Superset roles),
     * "superset-users" (only adminUsers, and the people they grant admin to), or "password" (named passwords from
     * LENSPACK_ADMIN_PASSWORDS or LENSPACK_ADMIN_PASSWORDS_FILE, on a sign-in of its own). password combines with either
     * of the others ("superset-role,password"). LENSPACK_ADMIN_ACCESS wins.
     */
    adminAccess?: string | string[];
    /** Owners under superset-users: Superset user names or id:<n>. LENSPACK_ADMIN_USERS (comma-separated) wins. */
    adminUsers?: string[];
    /**
     * Who may use the assistant: "superset-role" (the default: the users rule, or everyone signed in when it names no
     * role), "granted" (people admins add on the admin pages), "everyone", or a combination like "superset-role,granted".
     * LENSPACK_USER_ACCESS wins.
     */
    userAccess?: string | string[];
    /** People who may always use it under granted: Superset user names or id:<n>. LENSPACK_USERS (comma-separated) wins. */
    seedUsers?: string[];
  };
  /** The audit log in the state directory (audit.jsonl, monthly files). false turns it off. */
  audit?: false | { retentionDays?: number };
  /**
   * Where the admin pages are (docs/features/admin-panel.md#where-the-admin-pages-are). surface: "split" (the default:
   * Superset's Settings → AI assistant page holds what Superset needs, the admin panel the rest), "superset" (everything
   * on Superset's page, inside Superset's frame), or "separate" (everything on the admin panel; Superset's page links to
   * it). LENSPACK_ADMIN_SURFACE wins. Under auth.adminAccess: password, the pages are always separate.
   */
  admin?: { surface?: "split" | "superset" | "separate" };
  /** Superset datasets by id, or by table name (schema.table or table). With packs:, each pack names its own. */
  datasets?: (number | string)[];
  /**
   * Several packs on one Superset (docs/hosts/superset/packs.md): each with its name, datasets, dashboards, and optional
   * row scope, overlay and access rules. A dashboard belongs to at most one pack, and picks the pack its questions go
   * to. Without packs:, the top-level datasets, scope, dashboards and overlay are one pack, as before.
   */
  packs?: { name: string; extends?: string; datasets: (number | string)[]; dashboards: number[]; scope?: ScopeClause[]; overlay?: Overlay; access?: unknown[] }[];
  /** Words several packs share, by name (a pack takes them with extends:): any overlay part but pack and panel. */
  templates?: Record<string, Overlay>;
  /**
   * The pack's own row scope: filters every answer carries, for everyone, whatever they ask or pick on a dashboard
   * (one campaign: [{ dimension: campaign, op: eq, value: "2026-spring" }]). Each names a dimension; one with an
   * `entity` narrows only that dataset. A question on a dataset that can't be narrowed by it is refused (OUT_OF_SCOPE).
   * It narrows what Lenspack answers, not what Superset's own charts draw.
   */
  scope?: ScopeClause[];
  /**
   * Superset dashboard ids to read at start (LENSPACK_DASHBOARDS, comma-separated, wins). Under dashboardScope:
   * listed, also the only dashboards the assistant works on.
   */
  dashboards?: number[];
  /**
   * Which dashboards the assistant works on (env LENSPACK_DASHBOARD_SCOPE wins): "any" (the default), every dashboard
   * the person may open in Superset; "listed", only those in `dashboards`, and people's own copies of them made
   * through Lenspack. Elsewhere there is no button, and every route that takes a dashboard refuses it.
   */
  dashboardScope?: "any" | "listed";
  overlay?: Overlay;
  /**
   * People's own dashboards and saved layouts (docs/features/personal-dashboards.md). The switch is the personalDashboards
   * feature (on by default); the limits may also come from LENSPACK_MAX_DASHBOARDS_PER_USER and
   * LENSPACK_MAX_SAVED_CONFIGS_PER_USER, and an admin can change them on a running server.
   */
  personal?: { maxDashboardsPerUser?: number; maxSavedConfigsPerUser?: number };
  /**
   * Where the chat may change dashboards (docs/features/personal-dashboards.md): "superset" (the default), any dashboard
   * Superset lets the person edit; "own", only their own dashboards, so shared ones stay as they are and people
   * make their own copy to change. Admins are exempt unless adminsExempt is false. LENSPACK_EDIT_SCOPE and
   * LENSPACK_EDIT_SCOPE_ADMINS_EXEMPT win; an admin can change it on a running server.
   */
  editScope?: "superset" | "own" | { scope?: "superset" | "own"; adminsExempt?: boolean };
  /**
   * Limits on the queries Lenspack sends to Superset (docs/operating/query-safety.md): rows, groups and series points per
   * query, time ranges, queries per turn, at once and how long each may take; `heavy` for the limits of a dataset marked
   * heavy, and `datasets` (by id, table name or entity key) for one dataset's own. LENSPACK_QUERY_* and
   * LENSPACK_HEAVY_DATASETS win; an admin can tighten them on a running server (loosen only with confirm).
   */
  querySafety?: QuerySafetyConfig;
  /**
   * Tabs on dashboards (docs/features/tabs.md): which tabs the chat may change (editable: all or own), tabs it never
   * changes per dashboard id (protected), and how many tabs and widgets per tab the chat may make. The switches are
   * the chatTabs and playground features. LENSPACK_TABS_EDITABLE, LENSPACK_PROTECTED_TABS, LENSPACK_MAX_TABS_PER_DASHBOARD,
   * LENSPACK_MAX_TABS_PER_USER and LENSPACK_MAX_WIDGETS_PER_TAB win; an admin's value on the settings page wins over both.
   */
  tabs?: TabsConfig;
  /** Else LENSPACK_HOST, else 127.0.0.1. */
  host?: string;
  /** Else LENSPACK_PORT, else 8795. */
  port?: number;
  /** The path browsers reach this server under, when a proxy mounts it below Superset's own host (/lenspack). Else LENSPACK_PUBLIC_PATH. The fallback: a request through Superset's route says its own path (paths.ts), Superset's root included. */
  publicPath?: string;
  /** The board bookkeeping file; its directory holds the rest of the state. Else superset-boards.json in LENSPACK_STATE_DIR, else state/. */
  state?: string;
  /** Else LENSPACK_BUDGET_USD_PER_DAY and LENSPACK_BUDGET_USD_PER_USER_PER_DAY. */
  budget?: Budget;
};

/** The refusal on a dashboard whose pack's access rules leave the person out. */
const NOT_IN_PACK_MESSAGE = "The assistant isn't turned on for you on this dashboard.";
const web = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
/** A binding over no datasets: Superset's access asked about dashboards only. */
const emptyBinding = (): Binding => ({ datasets: new Map(), entityOf: new Map(), metrics: new Map(), measureOf: new Map(), columns: new Map(), dimensionOf: new Map(), geo: new Map() });
/** The admin routes an admin API key may call (docs/access/admin-api.md); every other path refuses a key. */
const KEY_ROUTE = /^\/_(superset|admin)\/(whoami|admin|settings|turns|audit|telemetry|audio|cache|personal|limits|tabs|usage)(\/|$)/;

export async function serveSuperset(path: string, env: NodeJS.ProcessEnv = process.env) {
  const file = resolve(path);
  const dir = dirname(file);
  const config = resolveSecrets(YAML.parse(readFileSync(file, "utf8")) as SupersetConfig, env, { file, allowEmpty: true });
  const log = (s: string) => console.error(`lenspack-superset: ${s}`);
  const supersetUrl = config.superset?.url ?? env.LENSPACK_SUPERSET_URL;
  if (!supersetUrl) throw new Error(`${file}: say where Superset's API is, as superset.url or LENSPACK_SUPERSET_URL`);
  // The packs (packs.ts): the top-level datasets, scope, dashboards and overlay as one, or several under packs:. Checked
  // before anything else, with which dashboards the assistant works on, so a mistake stops the start at once.
  const rawFile = YAML.parse(readFileSync(file, "utf8")) as Record<string, unknown> | null;
  const { specs, several } = (() => {
    try {
      return packSpecsFrom(config as unknown as Record<string, unknown>, rawFile, [], env);
    } catch (e) {
      throw new Error(`${file}: ${(e as Error).message}`);
    }
  })();
  const dashboardScope = (() => {
    try {
      if (!several) {
        const d = dashboardScopeFrom(config, env);
        specs[0]!.dashboards = d.dashboards;
        return d;
      }
      // With several packs, the assistant works on the dashboards they list (and people's own copies of them).
      const all = [...new Set(specs.flatMap((p) => p.dashboards))];
      return { dashboards: all, scope: boardScopeFrom("listed", all.map(dashboardBoard), { scope: "dashboardScope", list: "packs[].dashboards" }) };
    } catch (e) {
      throw new Error(`${file}: ${(e as Error).message}`);
    }
  })();
  // The tab rules: checked now, so a mistake stops the start.
  const configuredTabs = (() => {
    try {
      return tabsConfigFrom(config.tabs, env);
    } catch (e) {
      throw new Error(`${file}: ${(e as Error).message}`);
    }
  })();
  // The waits between start-up tries while Superset can't be reached or refuses (startup.ts), and where browsers reach
  // this server: checked now, with the rest of the config, so a mistake stops the start before Superset is asked anything.
  const waits = startupWaits(env);
  const configured = config.publicPath ?? env.LENSPACK_PUBLIC_PATH ?? "";
  const base = plainPath(configured);
  if (base === null) throw new Error(`${file}: publicPath (LENSPACK_PUBLIC_PATH) must be a plain path like /lenspack, not "${configured}"`);
  const port = Number(config.port ?? env.LENSPACK_PORT ?? 8795);
  const host = config.host ?? env.LENSPACK_HOST ?? "127.0.0.1";
  const statePath = resolve(dir, config.state ?? (env.LENSPACK_STATE_DIR ? join(env.LENSPACK_STATE_DIR, "superset-boards.json") : "state/superset-boards.json"));
  const stateDir = dirname(statePath);
  mkdirSync(stateDir, { recursive: true });
  // Set below, once the settings are read and Lenspack's Superset account is known.
  let client!: ReturnType<typeof supersetClient>;
  // Each pack's own language (packs[].language), over the deployment's on its dashboards; checked against the offer here.
  const admin = adminSettings(stateDir, config, env, { packLanguages: new Map(specs.flatMap((spec) => (spec.name && spec.language ? [[spec.name, spec.language] as const] : []))) });
  log(admin.featuresLine());
  log(admin.limitsLine());
  // The deployment's data boundary (@lenspack/policy boundary.ts, docs/hosts/superset/runtime.md): the deploy config's,
  // which an admin may narrow while the server runs (PUT settings/boundary), never widen. Everything below that reads
  // the datasets, the scope, the dashboards, the host and edit policies or the access modes reads it through boundary.
  let boundary: ReturnType<typeof boundarySetup> | undefined;
  const editPolicy = editPolicyFrom(env.LENSPACK_EDIT_POLICY ?? config.editPolicy);
  // Who holds Lenspack's admin role, by Superset role name: policy settles it (principalOf), never Superset's admin flag.
  const roleRules = roleRulesFrom(config.auth, env);
  const hostRights = supersetRights(roleRules);
  // Who is an admin and who may use the assistant, each one of three ways (docs/access/admin-access.md); policy decides
  // (rightsUnder, usersUnder, adminRights), these read the settings and keep the grants admins make.
  const adminAccess = adminAccessSetup({ config: config.auth, env, grants: settingsGrants(admin.settings, "adminGrants"), roster: settingsRoster(admin.settings), adminRoles: roleRules.admins ?? DEFAULT_SUPERSET_ADMINS, adminRolesFrom: env.LENSPACK_ADMIN_ROLES?.trim() ? "LENSPACK_ADMIN_ROLES" : config.auth?.admins ? "auth.admins" : undefined, log, narrow: () => boundary?.now() });
  const userAccess = userAccessSetup({ config: config.auth, env, grants: settingsGrants(admin.settings, "userGrants"), roles: hostRights.users, rolesFrom: env.LENSPACK_USER_ROLES?.trim() ? "LENSPACK_USER_ROLES" : config.auth?.users ? "auth.users" : undefined, narrow: () => boundary?.now() });
  // Read on every request: a grant or a revoke applies to the next one.
  // The host's role rules, narrowed to the roles an admin kept (never more than the deploy config's).
  const hostNow = {
    editors: hostRights.editors,
    maintainers: hostRights.maintainers,
    get admins() {
      return boundary ? narrowRights(hostRights, boundary.now()).admins : hostRights.admins;
    },
    get usage() {
      return boundary ? narrowRights(hostRights, boundary.now()).usage : hostRights.usage;
    },
    ...(hostRights.users ? { users: hostRights.users } : {}),
  } as Rights;
  const rights = accessRights(hostNow, adminAccess, userAccess);
  const ownRule = roleRules.admins !== undefined && roleRules.admins.join("\n") !== DEFAULT_SUPERSET_ADMINS.join("\n");
  const hostPolicy = hostPolicyFrom(env.LENSPACK_HOST_POLICY ?? config.hostPolicy);
  const accessFallback = accessFallbackFrom(env.LENSPACK_ACCESS_FALLBACK ?? config.accessFallback);
  if (config.scope !== undefined && config.scope !== null && !Array.isArray(config.scope)) throw new Error(`${file}: scope must be a list of filters, like [{ dimension: campaign, op: eq, value: 2026-spring }]`);
  boundary = boundarySetup({
    deploy: {
      // With several packs, every pack's datasets: an admin may narrow them, and each pack keeps the ones left.
      datasets: several ? [...new Map(specs.flatMap((p) => p.datasets).map((d) => [String(d), d])).values()] : (config.datasets ?? []),
      scope: (config.scope as unknown[] | undefined) ?? [],
      dashboards: dashboardScope.scope,
      hostPolicy,
      accessFallback,
      editPolicy,
      adminAccess: adminAccess.modes,
      adminRoles: roleRules.admins ?? DEFAULT_SUPERSET_ADMINS,
      usageRoles: roleRules.usage ?? roleRules.admins ?? DEFAULT_SUPERSET_ADMINS,
      adminUsers: adminAccess.owners,
      userAccess: userAccess.modes,
      ...(roleRules.users ? { userRoles: roleRules.users } : {}),
      seedUsers: userAccess.seeded,
    },
    settings: admin.settings,
    log,
    // Other datasets or another scope: the packs built again over them, checked as any pack change, then swapped in.
    rebuild: (next, commit) => rebuildAll(next, commit),
  });
  const bNow = () => boundary!.now();

  // Everything the config alone decides is checked by now. From here on the start needs Superset, which may be down,
  // restarting or refusing for a while: the address answers meanwhile (/healthz alive, /readyz not ready and why, the
  // rest 503 "starting"), and each step below is tried until it works (startup.ts). A mistake no wait fixes still stops
  // the start at once (StartupConfigError).
  const starting = startingServer({ port, host, log, reason: "signing in to Superset" });
  const step = <T>(what: string, f: () => Promise<T>) => {
    starting.reason(what);
    return untilItWorks(what, f, { log, waits, waiting: starting.reason }).catch((e: unknown) => {
      starting.close();
      throw e;
    });
  };
  // Lenspack's Superset account: given (LENSPACK_SUPERSET_PASSWORD), saved from an earlier start, or made now from a one-time admin sign-in.
  const account = await step("signing in to Superset", () =>
    serviceAccount({
      url: supersetUrl,
      username: config.superset?.username ?? "lenspack",
      stateDir,
      password: config.superset?.password ?? env[config.superset?.passwordEnv ?? "LENSPACK_SUPERSET_PASSWORD"] ?? undefined,
      admin: { username: env.SUPERSET_ADMIN_USERNAME, password: env.SUPERSET_ADMIN_PASSWORD },
      log,
    }),
  );
  client = supersetClient({ url: supersetUrl, username: account.username, password: account.password });
  // Each dataset is retried inside fetchDatasets when its answer comes back wrong (another dataset's, incomplete); a
  // request that fails is the start-up's to try again, so it says so once, with the wait.
  // The datasets a pack reads: its own (with several packs) or the deployment's, within the boundary an admin may narrow.
  const inBoundary = (d: number | string) => bNow().datasets.some((x) => String(x) === String(d));
  const datasetsOf = (spec: PackSpec) => (several ? spec.datasets.filter(inBoundary) : [...bNow().datasets]);
  const fetchFor = (spec: PackSpec) => fetchDatasets(client, datasetsOf(spec), { log });
  const initial = await step("reading the datasets from Superset", () => Promise.all(specs.map((spec) => fetchDatasets(client, datasetsOf(spec), { log, retryErrors: false }))));
  // What differs between Superset 5 and 6 on this side: the default basemap of the maps Lenspack writes.
  const superset = await supersetVersion(client);
  // A switched-off heatmap or map is refused by the connector's capabilities, read on every check.
  const on = (f: "heatmap" | "maps") => admin.features.on(f);
  const switchedOff = () => ({ ...(on("heatmap") ? {} : { heatmap: false }), ...(on("maps") ? {} : { points: false }) });

  /**
   * One pack as it runs: its runtime (the deploy config's overlay, with the changes admins made while the server ran laid
   * over it: pack-runtime.ts, docs/hosts/superset/pack-runtime.md), its own row scope, its connector and its Superset
   * access. A column or metric the pack can't use is left out or renamed with a warning, never a failed start; so are
   * mistakes in the overlay. Saved changes that no longer build are set aside for the deploy config alone.
   */
  type Slot = {
    spec: PackSpec;
    name: string;
    runtime: PackRuntime;
    layers: ReturnType<typeof packLayerStore>;
    live: () => LivePack;
    /** The pack's own context: its row scope, which every query anyone runs on it carries (decide() adds it to theirs). */
    scope: ReturnType<typeof packScope>;
    ctx: { scope?: ScopeClause[] };
    /** Replaced whole when the pack changes (swapPack): a turn already running keeps the one it began with. */
    connector: Connector;
    exampleRisks: PackRisk[];
    /** Each user's Superset access over this pack's datasets (hostPolicy: superset). */
    policy: HostPolicy;
  };
  // The pack's own row scope: with several packs, its own clauses; then the deployment's and any an admin added (boundary).
  const scopeOf = (spec: PackSpec) => [...spec.scope, ...bNow().scope];
  const scopeWordsOf = (spec: PackSpec) => (w: string) => {
    const own = spec.scope.length;
    const n = boundary!.deploy.scope.length;
    const i = Number(/^scope\[(\d+)\]/.exec(w)?.[1] ?? -1);
    if (i >= 0 && i < own) return `pack ${spec.name}'s ${w}`;
    if (i >= own + n) return `the scope clause an admin added, ${w.replace(/^scope\[\d+\]/, `scope[${i - own - n}]`)}`;
    return `the deploy config's ${w.replace(/^scope\[\d+\]/, `scope[${i - own}]`)}`;
  };
  const connectorFor = (binding: Binding) => guardedConnector(supersetConnector(client, binding, { log, capabilities: switchedOff }), safety.guard, { slots });
  const slotsByName = new Map<string, Slot>();
  const packList: Slot[] = specs.map((spec, i) => {
    const slot = { spec, exampleRisks: [] } as unknown as Slot;
    const say = several ? (line: string) => log(`pack ${spec.name}: ${line.replace(/^pack: /, "")}`) : log;
    slot.layers = several ? packLayerStore(stateDir, { log: say, file: `pack-layer.${spec.name}.json` }) : packLayerStore(stateDir, { log });
    slot.runtime = packRuntime({
      base: spec.overlay,
      // The overlay as the file writes it, env: references kept, for the export.
      raw: spec.raw,
      // The pack's scope, with any clauses an admin added (boundary): the pack is checked against it.
      scope: () => scopeOf(spec),
      scopeWords: scopeWordsOf(spec),
      store: slot.layers,
      fetch: () => fetchFor(spec),
      capabilities: () => ({ ...SUPERSET_CAPABILITIES, ...switchedOff() }),
      mapStyle: defaultMapStyle(superset.major),
      swap: (l) => swapPack(slot, l),
      log: say,
      // The scope's rows in the data, counted through the guarded connector of the pack being checked (pack-checks.ts).
      verify: (b, scope) => scopeRowsWarnings({ pack: b.pack, scope: packScope(scope, b.pack).clauses, connector: connectorFor(b.binding), nameOf: (e) => datasetName(b.binding, e), scopeWords: scopeWordsOf(spec) }),
      // The columns the pack was built from, for the next start (pack-datasets.json, the server's own user only).
      remembered: rememberedShapes(join(stateDir, several ? `pack-datasets.${spec.name}.json` : "pack-datasets.json")),
    });
    const built = slot.runtime.start(initial[i]!);
    slot.name = built.pack.pack;
    slot.live = () => slot.runtime.live();
    slot.scope = packScope(scopeOf(spec), built.pack);
    slot.ctx = slot.scope.clauses.length ? { scope: slot.scope.clauses } : {};
    slot.policy = supersetPolicy({ client, binding: () => slot.live().binding, log, dashboards: () => Object.values(dashboards), fallback: () => bNow().accessFallback });
    slotsByName.set(slot.name, slot);
    return slot;
  });
  const first = packList[0]!.live();
  const packName = packList[0]!.name;
  /** The first (with one pack, the only) pack in force. */
  const live = () => packList[0]!.live();
  /** The pack's version in force and who made it, for an open admin page to notice a change made elsewhere. */
  const versionOf = (slot: Slot) => {
    const v = slot.live().version;
    const by = slot.layers.get(v);
    return { version: v, ...(v && by ? { by: by.by, at: by.at } : {}) };
  };
  const packRevision = () => ({ pack: versionOf(packList[0]!), ...(several ? { packs: Object.fromEntries(packList.map((s) => [s.name, versionOf(s)])) } : {}) });
  const scopeLine = (slot: Slot) => slot.scope.clauses.map(clauseText).join("; ");
  for (const slot of packList) {
    const l = slot.live();
    // In a pack outside UTC, a dataset whose series Superset can't draw in that zone is said now, not found one question at a time.
    for (const w of [...l.warnings, ...l.newDimensions]) log(`warning: ${several ? `pack ${slot.name}: ` : ""}${w}`);
    log(`pack ${slot.name}: ${Object.keys(l.pack.entities).length} datasets, ${l.pack.dimensions.length} dimensions, ${l.pack.measures.length} measures${several ? `; dashboards ${slot.spec.dashboards.join(", ")}${slot.spec.access ? `; ${slot.spec.access.length} access rule(s)` : ""}` : ""}`);
    for (const w of slot.scope.warnings) log(`warning: ${several ? `pack ${slot.name}: ` : ""}${w}`);
    if (slot.scope.clauses.length) log(`${several ? `pack ${slot.name} ` : "pack "}scope: ${scopeLine(slot)}`);
  }
  log(`Superset ${superset.version ?? "5.x (no version reported)"}${several || config.overlay?.mapStyle ? "" : `; maps drawn on ${first.binding.mapStyle}`}`);
  /** Every pack's datasets, by entity: what dataset limits name (query safety) and telemetry says. The first pack's wins a shared key. */
  const allDatasets = (): Binding => {
    if (!several) return live().binding;
    const datasets = new Map(live().binding.datasets);
    for (const s of packList.slice(1)) for (const [e, d] of s.live().binding.datasets) if (!datasets.has(e)) datasets.set(e, d);
    return { ...live().binding, datasets };
  };
  if (several) {
    // One entity key for two different datasets: dataset limits and telemetry by that key can't tell them apart.
    const seen = new Map<string, { id: number; pack: string }>();
    for (const s of packList)
      for (const [e, d] of s.live().binding.datasets) {
        const was = seen.get(e);
        if (was && was.id !== d.id) log(`warning: packs ${was.pack} and ${s.name} both call a dataset "${e}" (datasets ${was.id} and ${d.id}); query limits set for "${e}" apply to both. Give one another name with overlay.entities`);
        else if (!was) seen.set(e, { id: d.id, pack: s.name });
      }
  }
  // Query safety: every query any caller sends (a board, the chat, the review) is checked against the deployment's
  // limits first, waits for one of maxConcurrent places, and is waited for at most timeoutSeconds.
  const safety = (() => {
    try {
      return supersetQuerySafety({ config: config.querySafety, env, binding: allDatasets, settings: admin.settings, log });
    } catch (e) {
      throw new Error(`${file}: ${(e as Error).message}`);
    }
  })();
  for (const w of safety.warnings()) log(`warning: ${w}`);
  log(safety.line());
  const slots = querySlots(() => safety.current().server.maxConcurrent);
  for (const slot of packList) slot.connector = connectorFor(slot.live().binding);
  // Risky definitions in a pack under the limits (a per-record column offered for grouping, a heavy dataset no time
  // range narrows, an example question the limits would refuse): said at start and whenever the pack changes, and in
  // the settings API. Warnings only; nothing is changed by them.
  const named = (slot: Slot, r: PackRisk): PackRisk => (several ? { ...r, message: `pack ${slot.name}: ${r.message}` } : r);
  const risksOf = (slot: Slot): PackRisk[] => packRisks(slot.live().pack, safety.current(), datasetFacts(slot.live().datasets, slot.live().binding)).map((r) => named(slot, r));
  const risksNow = (): PackRisk[] => packList.flatMap(risksOf);
  const exampleRisksNow = (): PackRisk[] => packList.flatMap((s) => s.exampleRisks);
  const checkPack = async (slot: Slot) => {
    for (const r of risksOf(slot)) log(`${r.level === "warning" ? "warning" : "note"}: ${r.message}`);
    slot.exampleRisks = (await exampleRefusals(slot.live().pack, slot.connector).catch(() => [])).map((r) => named(slot, r));
    for (const r of slot.exampleRisks) log(`warning: ${r.message}`);
  };
  for (const slot of packList) void checkPack(slot);
  // Does the scope keep rows of each dataset it narrows? Counted once the connectors are up; said in the log and the settings API.
  for (const slot of packList) void slot.runtime.verifyLive().then((found) => found.forEach((w) => log(`warning: ${several ? `pack ${slot.name}: ` : ""}${w}`)));
  // Superset's datasets looked at for changes since each pack was built, every ten minutes; each new finding is logged once.
  const driftSaid = new Set<string>();
  setInterval(() => {
    for (const slot of packList)
      void slot.runtime.checkDrift().then(() => {
        for (const w of slot.runtime.warnings().filter((x) => /changed after the pack was built|^after a reload:/.test(x))) {
          if (driftSaid.has(w)) continue;
          driftSaid.add(w);
          log(`warning: ${several ? `pack ${slot.name}: ` : ""}${w}`);
        }
      });
  }, DRIFT_EVERY_MS).unref();
  const dashboards: Record<string, number> = Object.fromEntries(dashboardScope.dashboards.map((d) => [dashboardBoard(d), d]));
  log(`dashboards: ${boardScopeLine(dashboardScope.scope, dashboardLabel)}`);
  // People's own dashboards and saved layouts: kept in files in the state directory, behind RecordStore.
  const links = fileRecords<PersonalDashboard>(join(stateDir, "personal-dashboards.json"), log);
  const layouts = fileRecords<SavedLayout>(join(stateDir, "saved-layouts.json"), log);
  // Tabs made through the chat, and who made each: kept in the state directory, behind RecordStore.
  const tabs = supersetTabs({
    records: fileRecords<TabRecord>(join(stateDir, "chat-tabs.json"), log),
    configured: configuredTabs,
    saved: () => admin.settings.get<TabsSaved>("tabs") ?? {},
    // Both need chat edits on: with them off, nobody changes a dashboard through the chat.
    switches: () => ({ create: admin.features.on("chatTabs") && admin.features.on("boardEdits"), playground: admin.features.on("playground") && admin.features.on("boardEdits") }),
    client,
    dashboardOf: (board) => dashboards[board],
    log,
  });
  log(tabsLine(tabs.rules()));
  // Which pack a board belongs to (several packs): a listed dashboard's, else the pack of the person's own dashboard
  // (kept on its link, or the one it was copied from), else none. With one pack, always that one.
  const listed = listedPacks(specs);
  // A dashboard just made for someone, before its link is written (personal.ts writes it right after binding).
  const making = new Map<string, string>();
  // What packOf found, for the readers that can't wait (an audit line, a saved layout fitted to a board).
  const known = new Map<string, string>();
  async function packOf(board: string, depth = 0): Promise<string | null> {
    if (!several) return packName;
    const found = listed.get(board) ?? making.get(board) ?? null;
    if (found) return found;
    const id = /^superset-(\d+)$/.exec(board)?.[1];
    if (!id || depth > 8) return null;
    const link = await links.get(id);
    if (!link) return null;
    const pack = link.pack && slotsByName.has(link.pack) ? link.pack : link.from !== null ? await packOf(dashboardBoard(link.from), depth + 1) : null;
    if (pack) known.set(board, pack);
    return pack;
  }
  const slotOf = async (board: string) => {
    const name = await packOf(board);
    return name ? (slotsByName.get(name) ?? null) : null;
  };
  /** The pack a board belongs to, from what is known now, else the first: only for naming (audit) and fitting a layout. */
  const slotNow = (board?: string) => (board ? slotsByName.get(listed.get(board) ?? making.get(board) ?? known.get(board) ?? "") : undefined) ?? packList[0]!;
  const store = supersetBoards({
    inner: memoryStore(),
    client,
    pack: first.pack,
    binding: first.binding,
    // With several packs, each board is read and written under its own pack's datasets.
    ...(several
      ? {
          packFor: async (board: string) => {
            const slot = await slotOf(board);
            if (!slot) throw new Error(`${board} belongs to none of the packs`);
            return { pack: slot.live().pack, binding: slot.live().binding };
          },
        }
      : {}),
    dashboards,
    stateFile: statePath,
    log,
    // The last check before saving: protected tabs as Superset has them now stay as they are.
    protectedTabs: (board, before) => tabs.protectedFor(board, before),
    // A chart Lenspack adds to someone's own dashboard is theirs in Superset.
    ownersOf: async (board) => {
      const link = dashboards[board] === undefined ? null : await links.get(String(dashboards[board]));
      return link ? [link.ownerId] : undefined;
    },
  });
  await step("reading the dashboards from Superset", () => store.seed());

  // The identity key comes from Superset (derived there from its SECRET_KEY); without it nobody is signed in. It is
  // tried for until Superset gives it, never given up on: a start before Superset (or before the plugin is loaded
  // there) recovers by itself, and GET /readyz says not ready meanwhile. The start waits for it about as long as before.
  starting.reason("waiting for the identity key from Superset");
  const keeper = identityKeeper({ fetch: () => identityKey(client), log });
  await Promise.race([keeper.first, new Promise((r) => setTimeout(r, 40_000).unref())]);
  const idKey = keeper.key;
  if (!idKey()) log("no identity key yet: every request is refused until Superset gives it (is lenspack_superset.py loaded in Superset?); still trying, and /readyz answers 503 until then");
  // In refusals: a deployment that names its own admins (roles, people or a password) is not asking for Superset admins.
  const adminName = adminAccess.modes.join(",") === "superset-role" && !ownRule ? "Superset admin" : "assistant admin";
  const settle = (id: Parameters<typeof principalOf>[0]) => principalOf(id, rights);
  /**
   * Whether the users rule leaves the person a request was signed for out: from the signed role names alone (one
   * HMAC check, no call to Superset), so the overlay script, which every Superset page already loads through
   * Superset's own route, can be answered with an empty one at no extra cost.
   */
  const leftOut = (req: IncomingMessage) => {
    if (!rights.users) return false;
    const id = identityOf(req, idKey);
    return !!id && !mayUse(settle({ user: id.u, roles: rolesOf(id), ...(userIdOf(id) !== undefined ? { userId: userIdOf(id) } : {}) }));
  };
  const auditLog = config.audit === false ? null : rotatingAudit(stateDir, { retentionDays: () => admin.runtime.audit.retentionDays() });
  // The policies in force at start: the deploy config's, or narrower when an admin narrowed them before a restart.
  const atStart = bNow();
  log(`identity: ${idKey() ? "signed by Superset" : "NO KEY (still trying)"}; edit policy ${atStart.editPolicy}; host policy ${atStart.hostPolicy}${atStart.hostPolicy === "superset" && atStart.accessFallback === "rls-only" ? " (rls-only fallback on a missing access route)" : ""}; audit ${auditLog ? `${auditLog.file} (${auditLog.retentionDays} days)` : "off"}; Superset account ${account.username} (${account.source})`);
  // Who is an admin and who may use it, in one line each, with where each setting came from (never the password).
  // First uses of admin rights go to the audit log (the admins roster).
  adminAccess.auditTo(auditLog?.audit);
  log(`${adminAccess.line()}${adminAccess.has("superset-role") && roleRules.usage ? `; user names on the usage board: ${roleRules.usage.join(", ") || "(none)"}` : ""}`);
  log(userAccess.line());
  // Admin API keys (docs/access/admin-api.md): how many and their names, never a key.
  log(adminAccess.apiKeys.line());
  // Where the admin pages are: the surface asked for, unless the password mode puts them on a page of their own.
  const surfaceFrom = env.LENSPACK_ADMIN_SURFACE?.trim() ? "LENSPACK_ADMIN_SURFACE" : config.admin?.surface ? "admin.surface" : null;
  // An admin may move them while the server runs (PUT settings/admin-surface); every reader asks surfaceNow().
  const surfaceChoice = surfaceSetting(admin.settings, adminSurfaceFrom(config.admin?.surface, env.LENSPACK_ADMIN_SURFACE), surfaceFrom);
  const surfaceNow = () => surfacePlan(surfaceChoice.value(), adminAccess.state().modes);
  const surface = surfaceNow();
  const surfaceWords = { split: "split (Superset's settings page holds what Superset needs; the admin panel the rest)", superset: "superset (everything on Superset's settings page)", separate: "separate (everything on the admin panel; Superset's settings page links to it)" };
  log(`admin pages: ${surfaceWords[surface.surface]} (${surfaceFrom ? `from ${surfaceFrom}` : "the default"})`);
  const surfaceWarnings = surface.asked ? [`admin pages: ${surfaceFrom} asks for ${surface.asked}, but admins sign in with a password (access password), so the admin pages are on their own (separate)`] : [];
  for (const w of [...adminAccess.warnings, ...userAccess.warnings, ...surfaceWarnings]) log(`warning: ${w}`);
  if (atStart.hostPolicy === "off")
    for (const line of [
      "WARNING: host policy is off (hostPolicy: off or LENSPACK_HOST_POLICY=off).",
      `WARNING: anyone signed in to Superset can read all ${new Set(initial.flat().map((d) => d.id)).size} configured dataset(s) in full through Lenspack: the chat, the filter menus and the board API.`,
      "WARNING: Superset's dataset permissions and row-level security do not apply to what Lenspack answers. Remove the setting to apply them (the default, hostPolicy: superset).",
    ])
      log(line);
  if (atStart.hostPolicy === "superset" && atStart.accessFallback === "rls-only")
    for (const line of [
      "WARNING: accessFallback is rls-only (accessFallback: rls-only or LENSPACK_ACCESS_FALLBACK=rls-only).",
      "WARNING: whenever Superset answers 404 for /api/v1/lenspack/access, Superset's dataset permissions and dashboard roles do not apply to that request: every configured dataset counts as readable, and only row-level security rules narrow it.",
      "WARNING: load lenspack_superset.py in every Superset process and remove the setting (the default, none, refuses such a request instead).",
    ])
      log(line);

  // Set once the runtime starts (rt.setHost): hands the board API, the chat and saved answers a new pack.
  let setHost: Runtime["setHost"];
  /** A change to the pack is in force (pack-runtime.ts): everything that reads the pack gets the new one from the next request on. */
  async function swapPack(slot: Slot, l: LivePack) {
    slot.connector = connectorFor(l.binding);
    // The row scope in force, over the new pack (an admin may have added clauses with it).
    const was = scopeLine(slot);
    slot.scope = packScope(scopeOf(slot.spec), l.pack);
    slot.ctx = slot.scope.clauses.length ? { scope: slot.scope.clauses } : {};
    if (scopeLine(slot) !== was) log(`${several ? `pack ${slot.name} ` : "pack "}scope: ${scopeLine(slot) || "none"}`);
    await setHost?.(slot.name, { pack: l.pack, packYaml: l.packYaml, connector: slot.connector, ctx: slot.ctx });
    // Every bound dashboard of the pack is read again under it, in the background: a chart may now match a measure, or no longer.
    void store.setPack(l.pack, l.binding, several ? async (board) => (await packOf(board)) === slot.name : undefined);
    for (const w of [...l.warnings, ...l.scopeWarnings, ...l.newDimensions, ...l.scopeRows]) log(`warning: ${several ? `pack ${slot.name}: ` : ""}${w}`);
    void checkPack(slot);
  }

  /**
   * The boundary's datasets or scope changed (an admin narrowed it): every pack built again over what is left, checked
   * first. With several packs all are checked before any is swapped in, so a narrowing one pack can't take changes none.
   */
  async function rebuildAll(next: ReturnType<typeof bNow>, commit: () => void) {
    const candidate = (spec: PackSpec) => ({ fetch: () => fetchDatasets(client, several ? spec.datasets.filter((d) => next.datasets.some((x) => String(x) === String(d))) : [...next.datasets], { log }), scope: [...spec.scope, ...next.scope] });
    if (!several) return packList[0]!.runtime.rebuild(candidate(packList[0]!.spec), commit);
    const warnings: string[] = [];
    for (const slot of packList) {
      const r = await slot.runtime.rebuild(candidate(slot.spec), () => {}, { dry: true });
      if (!r.ok) return { ...r, problems: r.problems.map((p) => `pack ${slot.name}: ${p}`) };
    }
    let committed = false;
    for (const slot of packList) {
      const r = await slot.runtime.rebuild(candidate(slot.spec), () => {
        if (!committed) commit();
        committed = true;
      });
      if (!r.ok) {
        log(`warning: pack ${slot.name} could not be built again for the narrowed boundary after the check passed (${r.problems.join("; ")}); it keeps its datasets until the next change or restart`);
        continue;
      }
      warnings.push(...r.warnings.map((w) => `pack ${slot.name}: ${w}`));
    }
    return { ok: true as const, warnings };
  }

  /** Binds a dashboard Lenspack knows the person may use (one they are on, or one just made for them, in `pack`). */
  async function bindId(id: number, pack?: string) {
    const board = `superset-${id}`;
    if (pack && several) making.set(board, pack);
    if (dashboards[board] === undefined) {
      dashboards[board] = id;
      await store.pull(board, true);
      log(`bound dashboard ${id}`);
    }
    return board;
  }
  const configLimits = personalLimitsFrom(config.personal, env);
  const limits = () => {
    const saved = admin.settings.get<{ maxDashboardsPerUser?: number; maxSavedConfigsPerUser?: number }>("personal") ?? {};
    return {
      on: admin.features.on("personalDashboards"),
      maxDashboardsPerUser: saved.maxDashboardsPerUser ?? configLimits.maxDashboardsPerUser,
      maxSavedLayoutsPerUser: saved.maxSavedConfigsPerUser ?? configLimits.maxSavedLayoutsPerUser,
    };
  };
  const personal = personalDashboards({
    client,
    store,
    pack: (board?: string) => slotNow(board).live().pack,
    bindBoard: bindId,
    // With several packs, a dashboard of someone's own belongs to the pack of the one it is made from or on.
    ...(several ? { packOfNew: async (dashboard: number | null) => (dashboard === null ? undefined : ((await packOf(dashboardBoard(dashboard))) ?? undefined)) } : {}),
    // "My dashboards" lists only those in the deployment's dashboard scope.
    boardScope: () => bNow().dashboards,
    links,
    layouts,
    limits,
    audit: auditLog?.audit,
    log,
    // Usage telemetry (docs/features/telemetry.md, item personal-dashboards): one event per action, if that item is on.
    telemetry: (e) => void admin.app.telemetry?.event({ user: e.user, roles: e.roles, board: e.board ?? null, pack: slotNow(e.board ?? undefined).name }, { type: e.event, how: e.how, data: e.data }).catch((err: Error) => log(`telemetry: ${err.message}`)),
    // Applying a saved layout keeps to the tab rules (applyLayout already needs the edit right).
    tabCheck: (who, board, before, after) => tabs.check({ user: who.user, userId: who.userId ?? undefined, admin: adminRights(who).administer, edits: true }, board, before, after),
  });

  // Where the chat may change dashboards: the config's (or environment's) scope, unless an admin set one.
  const configScope = editScopeFrom(config.editScope, env);
  const editScope = (): EditScope => {
    const saved = admin.settings.get<Partial<EditScope>>("editScope") ?? {};
    return { scope: saved.scope ?? configScope.scope, adminsExempt: saved.adminsExempt ?? configScope.adminsExempt };
  };
  const scopeWarning = () => editScopeWarning(editScope(), { personalOn: admin.features.on("personalDashboards"), editsOn: admin.features.on("boardEdits") });
  /** The edit scope as facts for policy (boardRights): the person's own boards, made or copied through Lenspack. */
  const editScopeOf = async (id: Identity) => {
    const scope = editScope();
    if (scope.scope !== "own") return undefined;
    const on = limits().on;
    const own = on ? (await links.list()).filter((l) => l.ownerId === id.i || l.owner === id.u).map((l) => l.board) : [];
    return editScopeFacts(scope, { own, personalOn: on });
  };
  /**
   * The deployment's facts about a person for policy: the edit scope, other people's own dashboards, which they may
   * not open, and under dashboardScope: listed, the only dashboards the assistant is on (the listed ones and the copies
   * of them people made through Lenspack, while that feature is on).
   */
  const callerFacts: CallerFacts = async (id, o) => {
    const facts = o.edit ? await editScopeOf(id) : undefined;
    const all = await links.list();
    const hidden = hiddenPersonalBoards(actorOf(id, rights), all);
    const only = boardsInScope(bNow().dashboards, madeBoards(all), { personalOn: limits().on });
    // With several packs, a request on a dashboard may open that dashboard's pack only (none: no pack at all).
    const signed = several ? signedBoard(id) : null;
    const pack = signed ? await packOf(signed) : null;
    const packs = signed ? { packs: pack ? [pack] : [] } : {};
    return { ...(facts ? { editScope: facts } : {}), ...(hidden.length ? { hiddenBoards: hidden } : {}), ...(only ? { onlyBoards: only } : {}), ...packs };
  };
  /** What policy says this person may do on the dashboard Superset signed for: Superset's rights, narrowed by the deployment's facts. */
  const rightsOn = async (id: Identity) => {
    const caller = callerOf(id, bNow().editPolicy, admin.features.on("boardEdits"));
    const facts = await callerFacts(id, { edit: !!caller.edit });
    const board = `superset-${id.d}`;
    const r = boardRights(settle({ ...caller, ...facts }), { id: board });
    // outOfScope: the deployment doesn't put the assistant on this dashboard (dashboardScope: listed).
    return { view: id.v === true && r.view, edit: r.edit, ...(r.readOnly ? { byScope: true } : {}), ...(inBoardScope(facts, board) ? {} : { outOfScope: true }) };
  };
  log(`edit scope ${configScope.scope}${configScope.scope === "own" ? ` (admins ${configScope.adminsExempt ? "exempt" : "not exempt"})` : ""}`);
  {
    const w = scopeWarning();
    if (w) log(`warning: ${w}`);
  }

  /**
   * Binds a dashboard (by id or slug) to a board on first use, so the overlay works on any dashboard in the
   * deployment's scope. Only the one Superset checked the user may view (the signed d), and only when policy puts it
   * in scope (a slug is read as its id first); a refusal for any other.
   */
  async function bind(idOrSlug: string, signed: number | null | undefined, who: Principal) {
    const head = await client.get<{ result: { id: number; dashboard_title: string } }>(`/api/v1/dashboard/${encodeURIComponent(idOrSlug)}`);
    const id = head.result.id;
    if (signed !== id) return { refused: "Superset did not check your access to this dashboard." };
    const board = dashboardBoard(id);
    if (!inBoardScope(who, board)) return { refused: OUT_OF_SCOPE_MESSAGE, code: "out-of-scope" };
    // The pack the dashboard belongs to, which its questions go to (several packs; with one, always that one).
    const slot = await slotOf(board);
    if (!slot) return { refused: OUT_OF_SCOPE_MESSAGE, code: "out-of-scope" };
    // The pack's access rules (several packs): someone they leave out gets no button on its dashboards.
    if (!decide(who, slot.live().pack, { name: slot.name, rules: slot.spec.access, host: slot.ctx, board })) return { refused: NOT_IN_PACK_MESSAGE, code: "not-in-pack" };
    if (dashboards[board] === undefined) {
      dashboards[board] = id;
      await store.pull(board, true);
      log(`bound dashboard ${id} (${head.result.dashboard_title})`);
    }
    // language: the chat's starting language on this dashboard, its pack's own default when it sets one (the overlay's button reads it).
    return { board, dashboard: id, title: head.result.dashboard_title, notes: store.notes.get(board) ?? [], pack: slot.name, examplesByLang: examplesByLanguage(slot.live().overlay.examples), language: { default: admin.languageFor(slot.name).default } };
  }

  /**
   * The routes that change a pack while the server runs (<prefix>/settings/pack…), for the pack named by ?pack= (default:
   * the first, with one pack the only). Each pack keeps its own versions.
   */
  const packRoutesFor = (prefix: string, o: Parameters<PackRuntime["routes"]>[1]) => {
    const per = new Map(packList.map((slot) => [slot.name, slot.runtime.routes(prefix, o)]));
    const root = `${prefix}/settings/pack`;
    return async (req: IncomingMessage, res: ServerResponse, url: URL, who: Principal): Promise<boolean> => {
      if (url.pathname !== root && !url.pathname.startsWith(`${root}/`)) return false;
      const which = url.searchParams.get("pack") ?? packName;
      const routes = per.get(which);
      if (!routes) return json(res, 404, { error: `no pack ${which} (${packList.map((s) => s.name).join(", ")})` }, NO_STORE), true;
      return routes(req, res, url, who);
    };
  };
  /** One pack as the settings API shows it, on a deployment with several. */
  const packDetails = (slot: Slot) => {
    const l = slot.live();
    return {
      name: slot.name,
      dashboards: slot.spec.dashboards,
      datasets: l.datasets.map((d) => ({ id: d.id, table: d.table_name, schema: d.schema ?? null, entity: l.binding.entityOf.get(d.id) ?? null })),
      dimensions: l.pack.dimensions.length,
      measures: l.pack.measures.length,
      scope: slot.scope.clauses,
      access: slot.spec.access ?? null,
      warnings: [...slot.runtime.warnings(), ...admin.packLanguageWarnings(slot.name).map((w) => `${w}, on this pack's dashboards`)],
      packLayer: { version: l.version, fields: Object.keys(l.layer), ...(l.notApplied ? { notApplied: l.notApplied } : {}) },
      // The pack's own language (null: the deployment's applies), and what applies on its dashboards now.
      language: slot.spec.language ? { own: slot.spec.language, applied: ((x) => ({ default: x.default, board: x.board, titles: x.titles }))(admin.languageFor(slot.name)) } : null,
    };
  };
  /**
   * The pack whose language the panel starts in on a board (<prefix>/info?board=): the board's pack, when the person may
   * open it; else none, and the deployment's language applies. With one pack, its language is the deployment's.
   */
  const languagePackOf = async (url: URL, who: Parameters<typeof principalOf>[0]): Promise<string | null> => {
    const board = url.searchParams.get("board");
    if (!several || !board) return null;
    const slot = await slotOf(board).catch(() => null);
    if (!slot?.spec.language) return null;
    // The settings routes are handed the settled caller (signedIn), as bind is: the pack's access rules apply here too.
    return decide(who as Principal, slot.live().pack, { name: slot.name, rules: slot.spec.access, host: slot.ctx, board }) ? slot.name : null;
  };
  const send = (res: ServerResponse, status: number, body: string, type: string) => {
    res.writeHead(status, { "content-type": type, ...NO_STORE });
    res.end(body);
  };
  // Where browsers reach this server when nothing says otherwise. Through the plugin, each request says it (with
  // Superset's own root, when Superset runs below a path of its host): see paths.ts.
  const paths = (req: IncomingMessage) => requestPaths(req, base);
  // Under admin access "password", the admin pages have a sign-in of their own at <base>/_admin/ (reachable through
  // Superset's route without a Superset session; docs/access/admin-access.md). Without a password set: refused, with why.
  const signIn = adminAccess.has("password") ? adminSignIn({ prefix: "/_admin", dir: stateDir, env, passwords: adminAccess.passwords, publicBase: (req) => paths(req).base, clientAddress: (req) => signedClient(req, idKey()), audit: auditLog?.audit, name: () => admin.brand.get().name, log }) : null;
  const passwordAdmin = signIn && !("refused" in signIn) ? signIn : null;
  if (signIn && "refused" in signIn) log(`warning: ${signIn.refused}`);
  // The assistant's name in the page's own words (brand), as text: escaped, never markup.
  const text = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const page = (name: string, vars: { base: string } & Record<string, unknown>) => {
    const brand = admin.brand.get();
    return readFileSync(join(web, name), "utf8").replaceAll("__BASE__", vars.base).replaceAll("__NAME__", text(brand.name)).replaceAll("__BUTTON__", text(brand.buttonLabel)).replace("/*__VARS__*/", `window.__lp=${scriptJson({ ...vars, brand })};`);
  };
  const supersetPort = config.superset?.publicPort ?? Number(new URL(supersetUrl).port);
  // How the chat opens: the config's overlay.panel, unless an admin set one (PUT settings/panel).
  const panelChoice = panelSetting(admin.settings, config.overlay?.panel);
  const panelNow = panelChoice.value;
  // The suggested questions, from the pack in force (an admin can change them while the server runs).
  const examples = (slot: Slot = packList[0]!) => examplesByLanguage(slot.live().overlay.examples);
  // Where browsers reach Superset: the config's publicUrl, else what Superset's route says it was reached as, with
  // Superset's root (/superset when it runs below a path of its host).
  const pageVars = (req: IncomingMessage, slot: Slot = packList[0]!) => {
    const fwd = (h: string) => String(req.headers[h] ?? "").split(",")[0]!.trim();
    const at = paths(req);
    const derived = fwd("x-forwarded-host") ? `${fwd("x-forwarded-proto") || "http"}://${fwd("x-forwarded-host")}${at.root}` : null;
    return { pack: slot.name, panel: panelNow(), supersetPort, supersetUrl: config.superset?.publicUrl?.replace(/\/+$/, "") ?? derived, supersetRoot: at.root, base: at.base, examples: examples(slot) };
  };
  // The overlay runs on Superset's origin and calls this server: allow exactly that origin (publicUrl's, else
  // the same host on Superset's port). Mounted under Superset's own host (publicPath), the calls are same-origin.
  const cors = (req: IncomingMessage, res: ServerResponse) => {
    try {
      const o = new URL(req.headers.origin ?? "");
      if (config.superset?.publicUrl ? o.origin !== new URL(config.superset.publicUrl).origin : o.port !== String(supersetPort)) return;
      res.setHeader("access-control-allow-origin", req.headers.origin!);
      res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
      res.setHeader("access-control-allow-headers", "content-type");
      res.setHeader("vary", "origin");
    } catch {
      /* no origin, or not a URL */
    }
  };

  // The definitions overlay, open questions and the daily review (review/ in @lenspack/serve), kept in the state
  // directory; the admin panel at /_superset/admin/ (through Superset: /lenspack/_superset/admin/).
  const review = admin.review({
    stateDir,
    // Read through the pack in force: the definitions, open questions and the daily review follow a change to the pack.
    hosts: packList.map((slot) => ({
      name: slot.name,
      get pack() {
        return slot.live().pack;
      },
      get connector() {
        return slot.connector;
      },
      get ctx() {
        return slot.ctx;
      },
    })),
    events: auditLog ? (from) => auditLog.since(from) : undefined,
    audit: auditLog?.audit,
    prefix: "/_superset",
    adminName,
    title: packList.map((s) => s.name).join(", "),
    log,
  });
  // The host and edit policies in force (boundary): an admin may turn the host policy on, or narrow the fallback and the
  // edit policy, while the server runs; never the reverse.
  const hostPolicyNow = () => bNow().hostPolicy;
  // Each user's Superset access is asked over the datasets of the pack a request is about: the pack in its path, else
  // its dashboard's. A request about no pack (the admin pages, the list of dashboards) asks about dashboards only.
  const noPack = several ? supersetPolicy({ client, binding: emptyBinding(), log, dashboards: () => Object.values(dashboards), fallback: () => bNow().accessFallback }) : null;
  const policyFor = async (req: IncomingMessage, id: Identity): Promise<HostPolicy> => {
    if (!several) return packList[0]!.policy;
    const route = apiRoute(req.url);
    let name: string | null = null;
    if (route.api && route.pack) {
      try {
        name = decodeURIComponent(route.pack);
      } catch {
        name = null;
      }
    } else {
      const signed = signedBoard(id);
      name = signed ? await packOf(signed) : null;
    }
    return (name ? slotsByName.get(name)?.policy : undefined) ?? noPack!;
  };
  const auth = supersetAuth(idKey, () => bNow().editPolicy, () => admin.features.on("boardEdits"), { current: async (req, id) => (hostPolicyNow() === "superset" ? policyFor(req, id) : undefined) }, callerFacts, rights);
  // The start of a link to a Superset page: Superset's root when this server is reached through Superset's host
  // ("" or "/superset"), else Superset's address.
  const supersetBase = (req: IncomingMessage) => {
    const at = paths(req);
    return at.base ? at.root : (pageVars(req).supersetUrl ?? "");
  };
  const mine = personalRoutes({
    personal,
    rights,
    adminName,
    identity: (req) => identityOf(req, idKey),
    rightsOn,
    // What the person may use of the pack, decided by policy from what Superset says about them, on the dashboard they are on.
    scope: async (req, board) => {
      const slot = await slotOf(board);
      if (!slot) return null;
      // Superset's access was read for the pack the request is about: a board of another pack is not decided with it.
      if (several) {
        const id = identityOf(req, idKey);
        const signed = id ? signedBoard(id) : null;
        if (!signed || (await packOf(signed)) !== slot.name) return null;
      }
      const caller = await auth.identify(req);
      const d = caller && decide(settle(caller), slot.live().pack, { name: slot.name, rules: slot.spec.access, host: slot.ctx, board });
      return d ? { ctx: d.ctx, capabilities: slot.connector.capabilities } : null;
    },
    bind: bindId,
    shownBoard: async (board, ctx) => {
      const b = await store.get(board);
      return b ? { config: shownConfig(b.config, ctx), title: b.config.title } : null;
    },
    limits,
    setLimits: (body) => {
      const next: Record<string, number> = { ...(admin.settings.get<Record<string, number>>("personal") ?? {}) };
      for (const [k, v] of Object.entries(body)) {
        if (k !== "maxDashboardsPerUser" && k !== "maxSavedConfigsPerUser") return { ok: false, error: `unknown setting "${k}" (maxDashboardsPerUser, maxSavedConfigsPerUser)` };
        if (v === null) delete next[k];
        else if (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 10_000) next[k] = v as number;
        else return { ok: false, error: `${k} must be a whole number from 0 to 10000, or null` };
      }
      admin.settings.set("personal", Object.keys(next).length ? next : undefined);
      return { ok: true };
    },
    editScope: () => ({ ...editScope(), defaults: configScope, warning: scopeWarning() }),
    setEditScope: (body) => {
      const next: Partial<EditScope> = { ...(admin.settings.get<Partial<EditScope>>("editScope") ?? {}) };
      for (const [k, v] of Object.entries(body)) {
        if (k === "scope") {
          if (v === null) delete next.scope;
          else if (v === "superset" || v === "own") next.scope = v;
          else return { ok: false, error: 'scope must be "superset" or "own", or null' };
        } else if (k === "adminsExempt") {
          if (v === null) delete next.adminsExempt;
          else if (typeof v === "boolean") next.adminsExempt = v;
          else return { ok: false, error: "adminsExempt must be true or false, or null" };
        } else return { ok: false, error: `unknown setting "${k}" (scope, adminsExempt)` };
      }
      admin.settings.set("editScope", Object.keys(next).length ? next : undefined);
      const w = scopeWarning();
      if (w) log(`warning: ${w}`);
      return { ok: true };
    },
    audit: auditLog?.audit,
    base: supersetBase,
    // Every answer says the settings' revision, so a page that just changed the limits holds the new one.
    reply: (res, status, body) => json(res, status, body, { ...NO_STORE, ETag: revisionTag(admin.settings.revision()) }),
    settingsWriter: (req, res, who, run) => asSettingsWriter(admin.settings, req, res, who, run),
  });
  /** Who is writing, for the tab rules: their names, admin role and edit right on this board, as policy settled them. */
  const tabActor = (who: ReturnType<typeof settle>, board: string): TabActor => ({ user: who.user, ...(who.userId !== undefined ? { userId: who.userId } : {}), admin: adminRights(who).administer, edits: boardRights(who, { id: board }).edit });
  const tabSettings = () => {
    const r = tabs.rules();
    // Protected tabs by dashboard id, as the config and the settings page name them.
    const protectedTabs = Object.fromEntries(Object.entries(r.protected).map(([b, ids]) => [b.replace(/^superset-/, ""), ids]));
    return { ...r, protected: protectedTabs, defaults: configuredTabs, saved: admin.settings.get<TabsSaved>("tabs") ?? {} };
  };
  /**
   * The admin routes for tabs: GET and PUT /_superset/settings/tabs (the rules), GET /_superset/tabs (every tab made
   * through the chat, on dashboards Lenspack has open, with its maker), DELETE /_superset/tabs/<dashboard>/<tab> (an
   * admin deletes one; ?confirm=1 when email reports are sent from it). Admins only.
   */
  async function tabRoutes(req: IncomingMessage, res: ServerResponse, url: URL, who: ReturnType<typeof settle>): Promise<boolean> {
    const settingsPath = url.pathname === "/_superset/settings/tabs";
    const listPath = url.pathname === "/_superset/tabs";
    const one = /^\/_superset\/tabs\/(\d+)\/(TAB-[A-Za-z0-9_-]{1,60})$/.exec(url.pathname);
    if (!settingsPath && !listPath && !one) return false;
    const audited = (action: string, outcome: "ok" | "refused" | "denied", detail = "") => auditLog?.audit({ at: new Date().toISOString(), user: who.user, action, outcome, ...(detail ? { detail: detail.slice(0, 300) } : {}) });
    if (!recordRights(who).settings) {
      if (req.method !== "GET") audited(`${req.method} ${url.pathname}`, "denied");
      return void json(res, 403, { error: `only ${adminName}s can do this` }, NO_STORE), true;
    }
    const tagged = () => ({ ...NO_STORE, ETag: revisionTag(admin.settings.revision()) });
    if (settingsPath && req.method === "GET") return void json(res, 200, tabSettings(), tagged()), true;
    if (settingsPath && req.method === "PUT") {
      if (!idKey()) return void json(res, 503, { error: "settings can't be changed until Superset gives the identity key" }, NO_STORE), true;
      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch {
        return void json(res, 400, { error: "body must be JSON" }, NO_STORE), true;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return void json(res, 400, { error: "body must be a JSON object" }, NO_STORE), true;
      // As one writer of the settings store: a change made on an older revision (If-Match) is refused there with 409.
      await asSettingsWriter(admin.settings, req, res, who, async () => {
        const r = tabsSettingsChange(admin.settings.get<TabsSaved>("tabs") ?? {}, body as Record<string, unknown>);
        if (!r.ok) return void json(res, 400, { error: r.error }, NO_STORE);
        admin.settings.set("tabs", Object.keys(r.next).length ? r.next : undefined);
        audited("PUT /_superset/settings/tabs", "ok", JSON.stringify(body));
        log(tabsLine(tabs.rules()));
        json(res, 200, { ok: true, ...tabSettings() }, tagged());
      }, tabSettings);
      return true;
    }
    if (listPath && req.method === "GET") {
      const boards: Record<string, BoardConfig | null> = {};
      const shown: Record<string, { title?: string; config: BoardConfig | null }> = {};
      for (const b of Object.keys(dashboards)) {
        const got = await store.get(b);
        boards[b] = got?.config ?? null;
        shown[b] = { title: got?.config.title, config: got?.config ?? null };
      }
      // tabs: the chat-made ones (as before); dashboards: every open dashboard's tabs for the settings page.
      const r = tabs.rules();
      return void json(res, 200, { tabs: await tabs.list(boards), dashboards: await tabs.overview(shown), limits: { maxPerDashboard: r.maxPerDashboard, maxPerUser: r.maxPerUser, maxWidgetsPerTab: r.maxWidgetsPerTab } }, NO_STORE), true;
    }
    if (one && req.method === "DELETE") {
      const board = `superset-${one[1]}`;
      const tab = one[2]!;
      if (dashboards[board] === undefined) return void json(res, 404, { error: `the assistant has not opened dashboard ${one[1]}` }, NO_STORE), true;
      const current = await store.get(board);
      if (!current?.config.tabs?.some((t) => t.id === tab)) return void json(res, 404, { error: `dashboard ${one[1]} has no tab ${tab}` }, NO_STORE), true;
      if (url.searchParams.get("confirm") !== "1") {
        const reports = await reportsOn(board, tab);
        if (reports === null || reports.length) return void json(res, 409, { error: reports === null ? "The email reports on this dashboard could not be checked; deleting the tab stops any sent from it. Send ?confirm=1 to delete it anyway." : `Email reports or alerts are sent from this tab (${reports.join(", ")}); deleting it stops them. Send ?confirm=1 to delete it anyway.`, reports }, NO_STORE), true;
      }
      // Through the same rules as any write: an admin deletes a tab made through the chat, never a protected one.
      const guarded = guardedStore(store, (b, before, after) => tabs.check({ ...tabActor(who, b), admin: true, edits: true }, b, before, after));
      const r = await guarded.patch({ id: board, ops: [{ op: "remove_tab", id: tab }], catalogue: catalogueFrom(((await slotOf(board)) ?? packList[0]!).live().pack), source: "admin" });
      audited(`DELETE ${url.pathname}`, r.ok ? "ok" : "refused", r.ok ? "" : r.error);
      return void json(res, r.ok ? 200 : 403, r.ok ? { ok: true, version: r.board.version } : { error: r.error }, NO_STORE), true;
    }
    return void json(res, 405, { error: "method not allowed" }, NO_STORE), true;
  }
  const reportsOn = (board: string, tab: string) => reportsOnTab(client, dashboards[board], tab);

  // The host's own options an admin changes while the server runs: how the chat opens, where the admin pages are.
  const hostSettings = supersetSettingsRoutes({
    areas: { panel: panelChoice.area, "admin-surface": surfaceChoice.area, boundary: boundary.area },
    access: () => adminAccess.state(),
    audit: auditLog?.audit,
    log,
    writable: () => !!idKey(),
    // As one writer of the settings store, like every settings route: a change made on an older revision is refused (409).
    writer: (req, res, who, run) => asSettingsWriter(admin.settings, req, res, who, run),
    headers: () => ({ ETag: revisionTag(admin.settings.revision()) }),
  });
  startRuntime({
    // The address that answered while starting: taken over, so it never goes dark.
    starting,
    // One host per pack. With several, each sees only its own dashboards' boards (packView), and its access rules apply.
    hosts: packList.map((slot) => ({ name: slot.name, pack: slot.live().pack, packYaml: slot.live().packYaml, connector: slot.connector, store: several ? packView(store, slot.name) : store, ctx: slot.ctx, boards: [], ...(slot.spec.access ? { access: slot.spec.access } : {}) })),
    app: {
      // Signed in by Superset; its role names read by the deployment's role rules (supersetRights), which auth carries.
      auth,
      audit: auditLog?.audit,
      ...admin.app,
      // The chat's tools for the person's own dashboards and layouts, on the dashboard Superset signed for.
      personal: (req, turn) => {
        const id = identityOf(req, idKey);
        if (!id || typeof id.d !== "number" || turn.boardId !== `superset-${id.d}` || !limits().on) return undefined;
        // Refused by the edit scope alone: Superset would let them edit, the deployment keeps the chat to their own.
        const byScope = !!turn.readOnly && canEdit(id, bNow().editPolicy, admin.features.on("boardEdits"));
        return personal.port(actorOf(id, rights), { dashboard: id.d, board: turn.boardId, view: id.v !== false, edit: !turn.readOnly, byScope }, supersetBase(req));
      },
      // The tab rules on the dashboard Superset signed for: the chat's tab tools and the check before each edit.
      tabs: async (req, turn) => {
        const id = identityOf(req, idKey);
        if (!id || typeof id.d !== "number" || turn.boardId !== `superset-${id.d}`) return undefined;
        const caller = await auth.identify(req);
        if (!caller) return undefined;
        const who = settle(caller);
        return tabs.port({ user: who.user, ...(who.userId !== undefined ? { userId: who.userId } : {}), admin: adminRights(who).administer, edits: !turn.readOnly }, turn.boardId);
      },
      // Every write by this caller (the chat, the board API, a restore) keeps to the tab rules.
      boardGuard: (_req, who) => (board, before, after) => tabs.check(tabActor(who, board), board, before, after),
      // Telemetry records the user's Superset role names as Superset signed them (none signed: none), and datasets by name.
      telemetryRoles: (req) => {
        const id = identityOf(req, idKey);
        return id ? (id.r ?? []) : undefined;
      },
      telemetryDataset: (entity) => allDatasets().datasets.get(entity)?.table,
      definitions: review.turn,
      // The most queries one chat turn may send (query safety).
      queriesPerTurn: safety.perTurn,
    },
    port,
    host,
    // Every model call, one JSON line in the state directory: today's spend (the budget, GET /api/_usage) is read back at start.
    usageFile: join(stateDir, "usage.jsonl"),
    // The config's caps (else LENSPACK_BUDGET_*), with an admin's over them (PUT settings/budget), read per turn.
    budget: admin.runtime.budget.get,
    log,
    health: () => ({ identity: !!idKey() }),
    // Not ready while there is no identity key: every request would be refused. /healthz stays 200 (liveness).
    ready: () => (idKey() ? { ready: true } : { ready: false, reason: "no identity key from Superset yet: is lenspack_superset.py loaded there?" }),
    routes: (rt) => {
      const { providers, budget } = rt;
      setHost = rt.setHost;
      // What chat has cost, as GET /api/_usage reports it, for the admin route /_superset/usage (and /_admin/usage): the
      // budget read now, the question limits the chat counts with.
      const usage = rt.ledger ? () => usageReport(rt.ledger!, rt.budget, admin.limitCounts) : undefined;
      // Changing the pack while it runs (<prefix>/settings/pack…): admins, decided by policy (packEditRights).
      const packRoutes = packRoutesFor("/_superset", { access: () => adminAccess.state(), seen: (who) => adminAccess.seen(who), audit: auditLog?.audit, adminName });
      // Superset's settings page, as the admin pages link to it.
      const supersetPage = (req: IncomingMessage) => `${paths(req).root}/ai-assistant/`;
      // The panel's page on each surface: the rest of the settings (split), everything (separate), or Superset's page
      // instead (superset). With the password alone, nobody signs in through Superset: its address for the panel leads to
      // the admin sign-in.
      const passwordOnly = adminAccess.modes.join(",") === "password";
      const adminPanel = review.routes(rt, {
        seen: adminAccess.seen,
        shell: (req) => {
          const now = surfaceNow();
          return { surface: now.surface, sections: now.panel === "none" ? "all" : now.panel, superset: true, supersetPage: supersetPage(req) };
        },
        pageRedirect: (req: IncomingMessage) => (passwordOnly ? `${paths(req).base}/_admin/` : surfaceNow().panel === "none" ? supersetPage(req) : null),
      });
      const settingsPage = adminRoutes({
        prefix: "/_superset",
        settings: admin,
        providers,
        budget,
        audit: auditLog,
        log,
        adminName,
        writable: () => !!idKey(),
        packOf: languagePackOf,
        supersetLogs: async (since) => {
          const r = await supersetActions(client, { dashboards: Object.values(dashboards), from: since, to: new Date() });
          return { available: r.available, ...(r.reason ? { reason: r.reason } : {}), count: r.actions.length, lastSeen: r.actions.reduce<string | null>((m, a) => (m === null || a.at > m ? a.at : m), null) };
        },
        // supersetRoot: where Superset runs on its host ("" or "/superset"), for the overlay's links to Superset's pages.
        // admin: how admins sign in, and where the admin pages are, for Superset's settings page (no names, no secrets).
        info: (url, req) => ({ pack: packName, ...(several ? { packs: packList.map((s) => s.name) } : {}), examples: examplesFor(examples(), url.searchParams.get("lang")), examplesByLang: examples(), panel: panelNow(), supersetRoot: paths(req).root, admin: { access: adminAccess.state().modes.join(","), surface: surfaceNow().surface, page: surfaceNow().hostPage, panel: surfaceNow().panel === "none" ? null : `${paths(req).base}${passwordOnly ? "/_admin/" : "/_superset/admin/"}`, signIn: adminAccess.has("password") ? `${paths(req).base}/_admin/` : null } }),
        details: () => ({
          pack: packName,
          datasets: live().datasets.map((d) => ({ id: d.id, table: d.table_name, schema: d.schema ?? null, entity: live().binding.entityOf.get(d.id) ?? null })),
          dimensions: live().pack.dimensions.length,
          measures: live().pack.measures.map((m) => ({ key: m.key, label: m.label, agg: m.agg })),
          // What the pack left out of Superset's catalogue or renamed, and why.
          warnings: packList[0]!.runtime.warnings(),
          // Changes admins made to the pack while the server ran (<prefix>/settings/pack): the version in force, 0 for none.
          packLayer: { version: live().version, fields: Object.keys(live().layer), ...(live().notApplied ? { notApplied: live().notApplied } : {}) },
          // The pack's own row scope, which every answer carries.
          scope: packList[0]!.scope.clauses,
          // With several packs: each pack, its dashboards, datasets, row scope, access rules and changes made while running.
          ...(several ? { packs: packList.map(packDetails) } : {}),
          superset: { url: supersetUrl, username: account.username, account: account.source },
          editPolicy: bNow().editPolicy,
          hostPolicy: hostPolicyNow(),
          accessFallback: bNow().accessFallback,
          dashboards: Object.values(dashboards),
          // Which dashboards the assistant works on: any, or only the listed ones (and people's own copies of them).
          dashboardScope: ((d) => (d.scope === "any" ? { scope: "any" } : { scope: "listed", dashboards: d.boards.map((b) => Number(dashboardLabel(b))) }))(bNow().dashboards),
          // The data boundary: the deploy config's, and how an admin narrowed it (PUT /_superset/settings/boundary).
          boundary: boundary!.area.view(!!idKey()),
          // People's own dashboards and saved layouts: the switch and the limits (PUT /_superset/settings/personal).
          personal: limits(),
          // Where the chat may change dashboards (PUT /_superset/settings/edit-scope), with a warning when no one can.
          editScope: { ...editScope(), defaults: configScope, warning: scopeWarning() },
          // The tab rules in force (PUT /_superset/settings/tabs), what the config and environment say, and what an admin saved.
          tabs: { ...tabSettings() },
          publicPath: base,
          // How the chat opens (PUT /_superset/settings/panel).
          panel: panelNow(),
          panelSetting: panelChoice.area.view(!!idKey()),
          // Where the admin pages are (admin.surface; PUT /_superset/settings/admin-surface), and what each page shows.
          adminPages: surfaceNow(),
          adminSurface: surfaceChoice.area.view(!!idKey()),
          // What can change while the server runs and what stays in the deploy config (@lenspack/policy runtime-config.ts).
          runtime: RUNTIME_CONFIG,
          // Limits on the queries sent to Superset (PUT /_superset/settings/query-safety).
          querySafety: { ...safety.view(!!idKey()), packRisks: [...risksNow(), ...exampleRisksNow()] },
        }),
        access: adminAccess,
        users: userAccess,
        revisionExtras: packRevision,
        usage,
      });
      // The password sign-in's admin pages: the same panel and settings routes under /_admin, for the password admin.
      // Password admins always get every section there, whatever the surface: they have no Superset page to use.
      const passwordPanel = passwordAdmin ? review.routes(rt, { prefix: "/_admin", base: "/_admin", adminName: "assistant admin", seen: adminAccess.seen, shell: (req) => ({ signOut: passwordAdmin.signOutPath(req), access: "password", surface: "separate", sections: "all", superset: true, supersetPage: supersetPage(req) }) }) : null;
      const passwordPack = passwordAdmin ? packRoutesFor("/_admin", { access: () => adminAccess.state(), seen: (who) => adminAccess.seen(who), audit: auditLog?.audit, adminName: "assistant admin" }) : null;
      const passwordSettings = passwordAdmin
        ? adminRoutes({ prefix: "/_admin", settings: admin, providers, budget, audit: auditLog, log, adminName: "assistant admin", writable: () => true, access: adminAccess, users: userAccess, details: () => ({ querySafety: { ...safety.view(true), packRisks: [...risksNow(), ...exampleRisksNow()] } }), revisionExtras: packRevision, usage })
        : null;
      /**
       * PUT <prefix>/settings/query-safety: an admin changes the query limits on a running server. Tighter than the
       * deployment's own settings is always allowed; looser answers 409 with what would loosen, unless the request
       * says "confirm": true. Audited either way.
       */
      const querySafetyRoute = async (req: IncomingMessage, res: ServerResponse, url: URL, who: Principal, prefix: string, name: string): Promise<boolean> => {
        const dry = url.pathname === `${prefix}/settings/query-safety/dry-run`;
        if (url.pathname !== `${prefix}/settings/query-safety` && !dry) return false;
        const audit = (outcome: "ok" | "denied" | "refused", detail: string) => auditLog?.audit({ at: new Date().toISOString(), user: who.user, action: dry ? "query-safety dry run" : "settings query-safety", outcome, detail: detail.slice(0, 500) });
        if (req.method !== (dry ? "POST" : "PUT")) return json(res, 405, { error: dry ? "POST" : "PUT" }, NO_STORE), true;
        if (!adminRights(who, adminAccess.state()).administer) return audit("denied", `not a ${name}`), json(res, 403, { error: `only ${name}s can do this` }, NO_STORE), true;
        // POST …/dry-run: every query shape the pack allows, compiled by Superset with result_type "query" and read for
        // risks; nothing is run. Optional body { cap } (default 200 shapes, at most 1000).
        if (dry) {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          let cap = 200;
          try {
            const b = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { cap?: unknown };
            if (b.cap !== undefined) {
              if (typeof b.cap !== "number" || !Number.isInteger(b.cap) || b.cap < 1 || b.cap > 1000) return json(res, 400, { error: "cap is a whole number of query shapes from 1 to 1000" }, NO_STORE), true;
              cap = b.cap;
            }
          } catch {
            return json(res, 400, { error: "send the options as JSON" }, NO_STORE), true;
          }
          const which = url.searchParams.get("pack");
          const slot = which ? slotsByName.get(which) : packList[0]!;
          if (!slot) return json(res, 404, { error: `no pack ${which}` }, NO_STORE), true;
          const l = slot.live();
          const report = await dryRun({ client, pack: l.pack, binding: l.binding, connector: slot.connector, safety: safety.current(), datasets: l.datasets, cap });
          audit("ok", `${report.shapes} shapes, ${report.compiled} compiled, ${report.findings.filter((f) => f.level === "danger").length} dangerous, ${report.refused.length} refused`);
          return json(res, 200, { ...report, text: dryRunText(report) }, NO_STORE), true;
        }
        let body: unknown;
        try {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          return json(res, 400, { error: "send the change as JSON" }, NO_STORE), true;
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "send the change as a JSON object" }, NO_STORE), true;
        // As one writer of the settings store: a change made on an older revision (If-Match) is refused there with 409.
        await asSettingsWriter(admin.settings, req, res, who, async () => {
          const r = safety.update(body as Record<string, unknown>);
          audit(r.status === 200 ? "ok" : "refused", r.status === 200 ? JSON.stringify(body) : String(r.body.error));
          json(res, r.status, r.status === 200 ? { ...r.body, querySafety: safety.view(true) } : r.body, { ...NO_STORE, ETag: revisionTag(admin.settings.revision()) });
        });
        return true;
      };
      /** Exports and shares done in Superset itself on the dashboards Lenspack works on, from Superset's action log (admins only). */
      const actionLog = async (res: ServerResponse, url: URL, who: Principal): Promise<boolean> => {
        if (url.pathname !== "/_superset/telemetry/superset-actions" || res.req.method !== "GET") return false;
        if (!recordRights(who).telemetry) return json(res, 403, { error: `only ${adminName}s can do this` }, NO_STORE), true;
        const day = (k: string, fallback: Date) => {
          const v = url.searchParams.get(k);
          const d = v ? new Date(v) : fallback;
          return Number.isNaN(d.getTime()) ? null : d;
        };
        const to = day("to", new Date());
        const from = to && day("from", new Date(to.getTime() - 7 * 86_400_000));
        if (!to || !from) return json(res, 400, { error: "from and to must be dates, like 2026-11-01" }, NO_STORE), true;
        return json(res, 200, { from: from.toISOString(), to: to.toISOString(), ...(await supersetActions(client, { dashboards: Object.values(dashboards), from, to })) }, NO_STORE), true;
      };
      /** The admin routes alone, for a caller with no Superset signature (an admin API key): the panel's API, the settings, the records. */
      const adminOnly = async (req: IncomingMessage, res: ServerResponse, url: URL, who: Principal): Promise<boolean> => {
        if (await adminPanel(req, res, url, who)) return true;
        if (await packRoutes(req, res, url, who)) return true;
        if (await querySafetyRoute(req, res, url, who, "/_superset", adminName)) return true;
        if (await hostSettings(req, res, url, who, "/_superset", adminName)) return true;
        await settingsPage(req, res, url, who);
        if (res.headersSent) return true;
        if (await mine.admin(req, res, url, who)) return true;
        if (await tabRoutes(req, res, url, who)) return true;
        return actionLog(res, url, who);
      };
      return async (req, res, url, signedIn) => {
        cors(req, res);
        if (req.method === "OPTIONS") return send(res, 204, "", "application/json");
        // Before the path is read at all: URL would resolve "..", so what the route acts on could differ from what Superset checked.
        const bad = pathRefusal(req.url);
        if (bad) return json(res, 400, { error: bad }, NO_STORE);
        if (url.pathname === "/healthz" || url.pathname === "/readyz") return;
        // An admin API key (docs/access/admin-api.md), read only when the deployment sets one: on the admin routes it is the
        // caller, whatever else the request carries; anywhere else (the chat, the data, a person's own pages) the request is
        // refused without the key being checked. Through Superset, a key reaches this server only by
        // the admin passthrough: Superset's plugin passes the header on for <root>/lenspack/_admin/… only, with the caller's
        // address signed, and on no other route. Directly on this server's address, /_superset/<route> takes it too.
        const key = adminAccess.apiKeys.on ? presentedKey(req) : null;
        if (key !== null) {
          if (!KEY_ROUTE.test(url.pathname))
            return json(res, 403, { error: "an admin API key works on the admin routes only (/_admin/whoami, /_admin/settings, /_admin/admin/api/…, /_admin/audit, /_admin/usage, …), not on the chat or the data", code: "api-key-admin-only" }, NO_STORE);
          const checked = await adminAccess.apiKeys.check(req, key, signedClient(req, idKey()));
          if ("status" in checked) return json(res, checked.status, { error: checked.error }, { ...NO_STORE, ...(checked.retryAfterS ? { "retry-after": String(checked.retryAfterS) } : {}) });
          // /_admin/<route> (the way through Superset's admin passthrough) is the same route as /_superset/<route>.
          const at = url.pathname.startsWith("/_admin/") ? new URL(`/_superset/${url.pathname.slice("/_admin/".length)}${url.search}`, url) : url;
          if (await adminOnly(req, res, at, checked.who)) return;
          if (res.headersSent) return;
          return json(res, 404, { error: "not found" }, NO_STORE);
        }
        if (url.pathname.startsWith("/api/")) return;
        // The password sign-in's admin pages, before Superset's signature is asked for: they carry none.
        if (url.pathname === "/_admin" || url.pathname.startsWith("/_admin/")) {
          if (!adminAccess.has("password")) return json(res, 404, { error: "not found: admins sign in through Superset on this deployment" }, NO_STORE);
          if (!passwordAdmin) return send(res, 503, `<!doctype html><meta charset="utf-8"><title>Admin sign-in</title><p style="font:15px system-ui;margin:40px;max-width:60ch">The admin sign-in is not set up: ${text((signIn as { refused: string }).refused)}</p>`, TYPES[".html"]!);
          if (await passwordAdmin.handle(req, res, url)) return;
          const who = passwordAdmin.identify(req);
          if (!who) {
            if (url.pathname === "/_admin" || url.pathname === "/_admin/" || url.pathname === "/_admin/index.html") {
              res.writeHead(302, { location: passwordAdmin.signInPath(req, url), ...NO_STORE });
              return void res.end();
            }
            return json(res, 401, { error: "sign in to the admin pages first" }, NO_STORE);
          }
          if (await passwordPanel!(req, res, url, who)) return;
          if (await passwordPack!(req, res, url, who)) return;
          if (await querySafetyRoute(req, res, url, who, "/_admin", "assistant admin")) return;
          if (await hostSettings(req, res, url, who, "/_admin", "assistant admin")) return;
          await passwordSettings!(req, res, url, who);
          if (res.headersSent) return;
          return json(res, 404, { error: "not found" }, NO_STORE);
        }
        // What Superset's plugin needs to draw its "AI assistant" menu entry by itself: the assistant's name, and the
        // role names or user names that make an admin (adminMenuHint). The plugin asks at most every five minutes, as the
        // assistant's own Superset account, so drawing a menu never waits for this server. Only that account may read it
        // (it names admins), and before the users rule: the account need not be a user. Showing the entry grants nothing.
        if (url.pathname === "/_superset/menu" && req.method === "GET") {
          const id = identityOf(req, idKey);
          if (!id) return json(res, 401, { error: "sign in to Superset first" }, NO_STORE);
          if (id.u !== account.username) return json(res, 403, { error: "only the assistant's own Superset account reads this" }, NO_STORE);
          return json(res, 200, { brand: { name: admin.brand.get().name }, admin: adminAccess.menuHint() }, NO_STORE);
        }
        // The scripts are public (Superset only includes them for signed-in users); everything else needs Superset's signature.
        const asset = /^\/(chat\.js|overlay\.js|mine\.js|chat\.css)$/.exec(url.pathname);
        // Someone the users rule leaves out gets an overlay that does nothing: no button, no chat (never cached).
        if (asset?.[1] === "overlay.js" && leftOut(req)) return send(res, 200, "/* The assistant isn't turned on for this account. */\n", TYPES[".js"]!);
        if (asset) return send(res, 200, readFileSync(join(web, asset[1]!), "utf8"), TYPES[asset[1]!.slice(asset[1]!.lastIndexOf("."))]!);
        const who = await signedIn();
        if (!who) return json(res, 401, { error: "sign in to Superset first" }, NO_STORE);
        // The users rule: left out, nothing here either (admins always pass, so their pages stay theirs).
        if (!mayUse(who)) return json(res, 403, { error: NOT_TURNED_ON_MESSAGE, code: "not-turned-on" }, NO_STORE);
        if (await adminPanel(req, res, url, who)) return;
        if (await packRoutes(req, res, url, who)) return;
        if (await querySafetyRoute(req, res, url, who, "/_superset", adminName)) return;
        if (await hostSettings(req, res, url, who, "/_superset", adminName)) return;
        await settingsPage(req, res, url, who);
        if (res.headersSent) return;
        if (await mine(req, res, url)) return;
        if (await tabRoutes(req, res, url, who)) return;
        if (await actionLog(res, url, who)) return;
        if (url.pathname === "/_superset/bind") {
          const bound = await bind(url.searchParams.get("dashboard") ?? "", identityOf(req, idKey)?.d, who);
          return "refused" in bound ? json(res, 403, { error: bound.refused, ...(bound.code ? { code: bound.code } : {}) }, NO_STORE) : json(res, 200, bound, NO_STORE);
        }
        if (url.pathname === "/_superset/dashboards") {
          const list = await client.get<{ result: { id: number; dashboard_title: string; changed_on_delta_humanized: string }[] }>("/api/v1/dashboard/?q=(page_size:100,order_column:changed_on_delta_humanized,order_direction:desc)");
          // Lenspack's account sees every dashboard: list only those Superset lets this user open. Superset answers
          // for admins too (they open all), so the one rule is boardRights over what Superset said.
          let shown = list.result;
          if (hostPolicyNow() === "superset") {
            const open = await viewableDashboards(client, who.user, shown.map((d) => d.id));
            const hiddenBoards = shown.filter((d) => !open.has(d.id)).map((d) => `superset-${d.id}`);
            shown = shown.filter((d) => boardRights({ ...who, hiddenBoards: [...(who.hiddenBoards ?? []), ...hiddenBoards] }, { id: `superset-${d.id}` }).view);
          } else shown = shown.filter((d) => boardRights(who, { id: `superset-${d.id}` }).view);
          return json(res, 200, shown.map((d) => ({ id: d.id, title: d.dashboard_title, changed: d.changed_on_delta_humanized })), NO_STORE);
        }
        const embed = /^\/superset\/(\d+)\/?$/.exec(url.pathname);
        if (embed) {
          // With several packs, the dashboard picks the pack the page's chat asks.
          const slot = await slotOf(dashboardBoard(Number(embed[1])));
          if (!slot) return json(res, 403, { error: OUT_OF_SCOPE_MESSAGE, code: "out-of-scope" }, NO_STORE);
          return send(res, 200, page("embed.html", { ...pageVars(req, slot), dashboard: Number(embed[1]) }), TYPES[".html"]!);
        }
        if (url.pathname === "/") return send(res, 200, page("index.html", pageVars(req)), TYPES[".html"]!);
        return json(res, 404, { error: "not found" }, NO_STORE);
      };
    },
    onListening: ({ providers }) => {
      log(`http://${host}:${port}/ (Superset ${supersetUrl}, ${Object.keys(dashboards).length} dashboard(s) bound, chat ${providers.length ? "on" : "off"}); admin pages at ${surface.surface === "separate" && adminAccess.modes.join(",") === "password" ? `${base}/_admin/` : `${surface.panel === "none" ? "Superset's /ai-assistant/" : `${base}/_superset/admin/`}${adminAccess.has("password") ? `, and ${base}/_admin/ for named passwords` : ""}`}`);
      void review.start();
    },
  });
}

/**
 * `lenspack query-check --config superset.yaml`: the dry run (dry-run.ts) from a terminal, before go-live. It reads
 * the same config as the server (the pack with any changes admins saved, the query limits with any an admin set),
 * signs in to Superset as Lenspack's account, and asks Superset to compile each query shape with result_type
 * "query": nothing is run. Returns the report and whether anything dangerous was found (exit code 1).
 */
export async function querySafetyCheck(path: string, o: { cap?: number; url?: string; username?: string } = {}, env: NodeJS.ProcessEnv = process.env) {
  const file = resolve(path);
  const dir = dirname(file);
  const config = resolveSecrets(YAML.parse(readFileSync(file, "utf8")) as SupersetConfig, env, { file, allowEmpty: true });
  const supersetUrl = o.url ?? config.superset?.url ?? env.LENSPACK_SUPERSET_URL;
  if (!supersetUrl) throw new Error(`${file}: say where Superset's API is, as superset.url, LENSPACK_SUPERSET_URL or --url`);
  const statePath = resolve(dir, config.state ?? (env.LENSPACK_STATE_DIR ? join(env.LENSPACK_STATE_DIR, "superset-boards.json") : "state/superset-boards.json"));
  const stateDir = dirname(statePath);
  const log = (s: string) => console.error(`lenspack query-check: ${s}`);
  const account = await serviceAccount({
    url: supersetUrl,
    username: o.username ?? config.superset?.username ?? "lenspack",
    stateDir,
    password: config.superset?.password ?? env[config.superset?.passwordEnv ?? "LENSPACK_SUPERSET_PASSWORD"] ?? undefined,
    admin: { username: env.SUPERSET_ADMIN_USERNAME, password: env.SUPERSET_ADMIN_PASSWORD },
    log,
  });
  const client = supersetClient({ url: supersetUrl, username: account.username, password: account.password });
  const superset = await supersetVersion(client);
  const settings = settingsStore(stateDir);
  // Each pack as the server would run it: the deploy config's overlay with the changes admins saved over it.
  const { specs, several } = packSpecsFrom(config as unknown as Record<string, unknown>, null, config.dashboards ?? [], env);
  const reports: { name: string; report: Awaited<ReturnType<typeof dryRun>> }[] = [];
  for (const spec of specs) {
    const datasets = await fetchDatasets(client, spec.datasets, { log });
    const saved = (several ? packLayerStore(stateDir, { log, file: `pack-layer.${spec.name}.json` }) : packLayerStore(stateDir, { log })).current();
    const overlay = saved.version ? applyPackLayer(spec.overlay, saved.layer as PackLayer) : spec.overlay;
    const built = buildPack(datasets, overlay, { scope: several ? spec.scope : config.scope, capabilities: SUPERSET_CAPABILITIES, mapStyle: defaultMapStyle(superset.major) });
    const safety = supersetQuerySafety({ config: config.querySafety, env, binding: () => built.binding, settings: { get: settings.get, set: () => {} }, log });
    const connector = guardedConnector(supersetConnector(client, built.binding), safety.guard);
    reports.push({ name: built.pack.pack, report: await dryRun({ client, pack: built.pack, binding: built.binding, connector, safety: safety.current(), datasets, cap: o.cap }) });
  }
  const report = reports[0]!.report;
  const text = several ? reports.map((r) => `pack ${r.name}\n${dryRunText(r.report)}`).join("\n\n") : dryRunText(report);
  return { report: several ? reports : report, text, dangerous: reports.some((r) => r.report.findings.some((f) => f.level === "danger")) };
}
