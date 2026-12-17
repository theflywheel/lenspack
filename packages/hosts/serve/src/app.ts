import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { type ModelMessage, type ToolSet, type UIMessage, type UIMessageChunk, type UIMessageStreamWriter, convertToModelMessages, createUIMessageStream, createUIMessageStreamResponse, stepCountIs, streamText } from "ai";

import { type BoardConfig, type BoardOp, type BoardStore, type Catalogue, NOT_SHARED, type Ownership, type Query, type Sharing, type PersonalPort, type WriteCheck, RefusedWrite, applyOps, guardedStore, boardConfigSchema, changesSince, describeChanges, emptyBoard, opSchema, querySchema, recentRemovals, stagedStore, summarise } from "@lenspack/core";
import { type Connector, type Ctx, type Notice, ResolveError, budgetedConnector, checkOps, dimensionValues, emptyQueryMeter, explain, meteredConnector, resolveBoard, widgetPage, widgetQuery } from "@lenspack/engine";
import { type AnswerCard, type Asker, type DataCall, type ProposalStore, type Reuse, type ReuseBase, type ReuseTurn, type TurnDefinitions, type Telemetry, type TurnCapture, type TurnGate, type TurnLog, type TurnResult, type TabPort, answerCard, boardTools, clarifyOf, clarifyTool, definitionsKey, earlierRepliesText, failedTurnLine, failureKinds, localTurnGate, looksLikeEdit, memoryTurnLog, messageLanguage, queriedLines, quickReplyOf, selectionsFrom, tabsText, toVercelAI, unconnectedText, turnKeyOf, viewFrom, widgetChanges } from "@lenspack/agent";
import { NOT_TURNED_ON_MESSAGE, type Principal, accessNote, adminRights, answerView, boardRights, decide, limitLanguage, limitMessage, mayUse, offeredModels, otherTenant, principalOf, sameUser, sharingShown, shownConfig, showsStatement, viewerSelections } from "@lenspack/policy";
import { type Pack, catalogueFrom } from "@lenspack/pack";

import type { Audit } from "./audit";
import { type Access, type AuthAdapter, NO_RIGHTS, type PackRule, type Rights, withRights } from "./auth";
import type { LimitCounter, LimitPlace } from "./limits";
import { type ExportFormat, type ExportSettings, describeExport, exportSlots, mayExport, streamExport } from "./export";
import { BodyTooLarge, escapeHtml, json, readBody, readJson as read, scriptJson, serveStatic } from "./http";
import { type Provider, effortFor, publicView, shapeCall, stopOnRepeatedRefusals } from "./llm";
import { type Budget, type CallRecord, type UsageLedger, type UsageSink, overBudget, recordCall, turnCost, turnSummary, usageLedger, usageReport, withMeter } from "./metering";
import { type Brand, DEFAULT_BRAND_NAME } from "./brand";
import { type LanguagePolicy, catalogueText, promptVersionFor, systemParts } from "./prompt";
import { waitForTurn, withRetryWindow } from "./queue";
import { keepReplyScripts, replyScripts, userTexts } from "./reply-script";
import { prewarmTurns, savedChunks, smallModel } from "./reuse";
import { type Finding, ROLLBACK_PROMPT, type Review, fixPrompt, isEditResult, materialFindings, refusalsFrom, reviewTurn, rolledBackLine, unavailable, wantsReview } from "./review";
import { LANGUAGE, type SpeechOptions, SpeechError, audioFormat, fitsLanguages, scriptOf, speechRecord, transcribe } from "./speech";
import type { AudioStore } from "./audio";

/** Sent, tools off, when the step cap ends a tool loop before the model has said anything. */
export const CLOSING_PROMPT =
  "You have used all the steps for this turn, so no more tool calls. In one or two plain sentences, in the language the user wrote in, say what is now different on the board compared with the start of the turn (from the two boards below, not from the last tool result) and what is still not done.";

// The board API that @lenspack/react's host callbacks talk to, for any number
// of packs, each bound to its own source. Nothing here knows which backend a
// pack runs on: it holds a Connector.

/**
 * A board as ops, and optionally the exact grid it was designed on: a
 * layout (coordinates per widget) and grid settings a migrated dashboard
 * must keep to match the original.
 */
export type BoardFile = { id: string; title: string; ops: unknown[]; layout?: { i: string; x: number; y: number; w: number; h: number }[]; grid?: { cols?: number; rowHeight?: number } };

export type Host = {
  name: string;
  pack: Pack;
  packYaml: string;
  connector: Connector;
  store: BoardStore;
  ctx: Ctx;
  boards: BoardFile[];
  proposals?: ProposalStore;
  catalogue?: Catalogue;
  /** Who may open the pack and what of it they see (lenspack.yaml packs[].access). */
  access?: PackRule[];
  /**
   * Keys the source can't answer right now, and why (read on every request): a query naming one is refused with the
   * notice, which a board draws in place of the widget and the chat passes on. The usage pack's keys whose telemetry
   * fields are switched off, for example.
   */
  unavailable?: () => ReadonlyMap<string, Notice> | undefined;
  /** The source's row cap per statement (its maxRows), when it has one: an export's pages stay under it. */
  rowCap?: number;
};

export type AppOptions = {
  /** A built client to serve for every non-API path (single-page fallback to index.html). */
  ui?: string;
  providers?: Provider[];
  /** `{ reviewer, escalate, router }` provider names; router is the small model that pairs a question with a saved answer. */
  roles?: { reviewer?: string; escalate?: string; router?: string };
  /** False turns the reviewer off for every turn (a deployment's switch, read per turn). Absent means on. */
  review?: () => boolean;
  log?: (line: string) => void;
  /**
   * Who a request is. Absent, the API is open: anyone who reaches it may read
   * and edit every board. With it, an unknown caller gets 401, a caller
   * without edit rights cannot change boards, and each caller's tenant and
   * row scope narrow every query they run.
   */
  access?: Access;
  /** Told of every change, refused change and denied request, with the user. */
  audit?: Audit;
  /** The UI's sign-out link, when the access hook has none of its own. */
  signOutUrl?: string;
  /**
   * How people sign in (lenspack.yaml auth:): who a request is, the adapter's
   * own /auth/ routes, and where a page without a session is sent. Takes the
   * place of access; rights are applied above it.
   */
  auth?: AuthAdapter;
  /** Rights by user and role (editors, maintainers, usage), for whoever the adapter names. */
  rights?: Rights;
  /** How the UI presents itself (lenspack.yaml `ui:`), written into the page it is served in. */
  page?: { title?: string; home?: string; intro?: string };
  /** How many of the latest user turns the chat model is sent, with the replies between them. Default 8. Read per turn when a function. */
  historyTurns?: number | (() => number);
  /** Where each chat turn's cost and each pack's queries are counted (GET /api/_usage), and the budget is checked. One is made if absent. */
  ledger?: UsageLedger;
  /** More sinks for the chat's model calls (the usage file). Process-wide sinks (addUsageSink) receive them anyway. */
  usageSinks?: UsageSink[];
  /** Daily caps on priced chat spend; over one, chat answers 429 before any model call. Read per turn when a function (an admin may change them). */
  budget?: Budget | (() => Budget | undefined);
  /**
   * An admin's choice among the providers (PUT settings/models): the models offered, by name (null: all), which the
   * chat menu lists and a turn may use, and the model each role uses over `roles`. Read per turn.
   */
  models?: { offered?: () => readonly string[] | null; roles?: () => { reviewer?: string; escalate?: string; router?: string } };
  /**
   * Per-person question limits (limits.ts, docs/features/limits.md): a daily quota and rolling windows. Over one, chat
   * answers 429 with Retry-After before any model or data call. Absent, or with no limit set: no limits.
   */
  limits?: LimitCounter;
  /**
   * The chat model (a provider name) and effort to use when the client asks for none, read on
   * every turn so a settings page can change them on a running server. Unset, unknown or
   * unavailable: the first available provider and its default effort, as before.
   */
  chatDefault?: () => { model?: string; effort?: string } | undefined;
  /** Speech to text for the chat's mic (POST /api/_stt). Absent, or without a key, the mic is off. */
  speech?: SpeechOptions;
  /**
   * The deployment's language rules (settings, read per turn). With it, each
   * turn's prompt says which language to reply and title in; the request's
   * `language` ("auto", "fr", …) is the user's pick. Asked with the turn's
   * pack name, so a pack may have a board language of its own.
   */
  language?: (pack?: string) => Omit<LanguagePolicy, "reply">;
  /** Usage telemetry (@lenspack/agent telemetry.ts): a record per turn and transcription, and POST /api/_telemetry for client events. */
  telemetry?: Telemetry;
  /** The caller's role names as telemetry records them (Superset's signed role names); absent, the sign-in's roles. */
  telemetryRoles?: (req: IncomingMessage) => string[] | undefined;
  /** The dataset name telemetry records for a pack entity (Superset: the dataset's table name); absent, the entity key. */
  telemetryDataset?: (entity: string) => string | undefined;
  /** Kept recordings of spoken questions (audio.ts): off unless speech.keepAudio is on; also gates the mic on a consent notice. */
  audio?: AudioStore;
  /** Saved answers and plans (@lenspack/agent reuseLayer): a repeated question is answered without the model. Absent, every turn runs the model. */
  reuse?: Reuse;
  /** How many model turns run at once, and how many wait (@lenspack/agent TurnGate). Absent: a queue with the defaults (8 at a time). */
  queue?: TurnGate;
  /**
   * The most queries one chat turn may send (query safety, docs/operating/query-safety.md), read at the start of each
   * turn, and the words of the refusal past it. Absent: no limit.
   */
  queriesPerTurn?: () => { max: number; message: string };
  /**
   * What each chat turn did, under the key its client sent (@lenspack/agent turns.ts): a reply cut off on its way can
   * be recovered (GET turn?key=), and asking again with the same key never runs the turn twice. Absent: kept in the process.
   */
  turns?: TurnLog;
  /**
   * The review system's per-turn hooks (review/system.ts): the admin's definitions overlay merged into the pack,
   * its version, the clarify switch and the open-questions log. Absent, the pack is used as its file says.
   */
  definitions?: TurnDefinitions;
  /**
   * The caller's own dashboards and saved layouts, for a host that keeps them (Superset): the chat's tools to
   * make, copy and delete one and to save and apply layouts. Absent, or undefined for a request, the tools are not offered.
   */
  personal?: (req: IncomingMessage, turn: { user: string; pack: string; boardId: string; readOnly?: string }) => PersonalPort | undefined;
  /**
   * The deployment's tab rules for this person on this board (a host with tabs, policy's tabRights through it): the
   * chat's tab tools, the check every chat edit passes before it is queued, and lines for the prompt. Absent, or
   * undefined for a request: no tab tools, and edits are checked by nothing but the host's rights.
   */
  tabs?: (req: IncomingMessage, turn: { user: string; pack: string; boardId: string; readOnly?: string }) => Promise<TabPort | undefined>;
  /**
   * Asked before every write to a board by this caller, whatever starts it (the chat, the board API, a restore, a
   * dragged layout): the host wires it to policy (the tab rules). Absent, or undefined for a request: nothing is asked.
   */
  boardGuard?: (req: IncomingMessage, who: Principal) => WriteCheck | undefined;
  /**
   * What the deployment allows of the answer card ("How this was worked out"), read per turn: on
   * unless `on` is false; the statements shown unless `sql` is false. Policy only narrows it.
   */
  explain?: () => { on?: boolean; sql?: boolean } | undefined;
  /**
   * What the assistant is called (brand.ts), read per turn and per page: the name the prompt introduces it by, the
   * answer card's and busy reply's words, and the bundled UI's page. Absent: Lenspack.
   */
  brand?: () => Brand;
  /** Downloads of a widget's or a chat answer's data as CSV or XLSX (lenspack.yaml `export:`, export.ts). Absent: off. */
  export?: ExportSettings | null;
};

/**
 * The version of a pack's definitions as a chat turn reads them: the pack file's version and the admin's overlay.
 * It changes whenever either does, so anything that keeps answers (a cache) can key on it.
 */
export async function definitionsVersion(defs: TurnDefinitions | undefined, name: string, pack: Pack): Promise<string> {
  return defs ? await defs.version(name, pack) : definitionsKey(pack, "d0");
}

/** A tool result in a few fields for the audit line: whether it worked, how many rows, the error. */
function resultShape(output: unknown): { ok?: boolean; rows?: number; error?: string } {
  if (!output || typeof output !== "object") return {};
  const o = output as { ok?: boolean; applied?: boolean; rows?: unknown; error?: unknown };
  const ok = o.ok ?? o.applied;
  return { ...(typeof ok === "boolean" ? { ok } : {}), ...(Array.isArray(o.rows) ? { rows: o.rows.length } : {}), ...(typeof o.error === "string" ? { error: o.error.slice(0, 200) } : {}) };
}

const OPEN = principalOf({ user: "anonymous", edit: true, maintain: true, usage: true });

/** The board API's route as the server reads a request: /api/<pack>/<board>/<action>. Empty parts are absent. */
export type ApiRoute = { api: boolean; pack?: string; board?: string; action?: string };

/**
 * The parts of a request's path that the board API acts on. URL resolves "." and ".." segments (written plainly or
 * as %2e), so these are the parts after that. A sign-in that grants rights on one board reads the board from here
 * too, so the board it checks is the board the request changes.
 */
export function apiRoute(target: string | undefined): ApiRoute {
  const [, api, pack, board, action] = new URL(target ?? "/", "http://x").pathname.split("/");
  return { api: api === "api", pack: pack || undefined, board: board || undefined, action: action || undefined };
}
const randomId = (prefix: string) => `${prefix}_${Math.random().toString(36).slice(2, 10)}`;

// A board is shared by name with at most this many people; more is a case for everyone.
const MAX_PEOPLE = 200;
/**
 * Who a share request names: { everyone, people }, or the older { shared } (true: everyone, the people
 * named kept; false: nobody). Names are trimmed, and repeats and the owner left out, whatever their case. A string says what is wrong.
 */
function sharingFrom(body: unknown, board: Ownership): Sharing | string {
  const b = (body ?? {}) as { shared?: unknown; everyone?: unknown; people?: unknown };
  if (b.everyone === undefined && b.people === undefined) {
    if (typeof b.shared !== "boolean") return "say who to share with: { everyone: true or false, people: [user names] }";
    return b.shared ? { everyone: true, people: board.people ?? [] } : NOT_SHARED;
  }
  if (b.everyone !== undefined && typeof b.everyone !== "boolean") return "everyone is true or false";
  if (b.people !== undefined && !(Array.isArray(b.people) && b.people.every((p) => typeof p === "string"))) return "people is a list of user names";
  // A name is one person whatever its case: the first spelling stays.
  const people: string[] = [];
  for (const p of ((b.people ?? []) as string[]).map((p) => p.trim())) if (p && !people.some((q) => sameUser(p, q)) && !sameUser(p, board.owner ?? "")) people.push(p);
  if (people.length > MAX_PEOPLE) return `a board is shared by name with at most ${MAX_PEOPLE} people; share it with everyone instead`;
  if (people.some((p) => p.length > 200)) return "a user name is at most 200 characters";
  return { everyone: b.everyone === true, people };
}

/**
 * The last n user turns and everything after them. A cut falls only before a
 * user message, and a UI message holds its tool calls with their results, so
 * no call is parted from its result.
 */
export function recentTurns(messages: UIMessage[], n: number): UIMessage[] {
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === "user" && ++seen === n) return messages.slice(i);
  return messages;
}

/** Builds a board from a pack's ops file — the same path the model uses. */
export function buildBoard(pack: Pack, file: BoardFile): BoardConfig {
  const ops = file.ops.map((op) => opSchema.parse(op)) as BoardOp[];
  const result = applyOps(emptyBoard(pack, file.title), ops, catalogueFrom(pack));
  if (!result.ok) throw new Error(`Board ${pack.pack}/${file.id} op ${result.opIndex}: ${result.error}${result.hint ? ` (${result.hint})` : ""}`);
  const config = boardConfigSchema.parse({
    ...result.config,
    ...(file.grid ? { grid: { ...result.config.grid, ...file.grid } } : {}),
    ...(file.layout ? { layout: file.layout.filter((l) => result.config.widgets[l.i]) } : {}),
  });
  return config;
}

/**
 * Puts a pack's board files in its store. A file that changed since it was
 * last put there lands as a new version; what was changed in the app stays
 * in the board's history.
 */
export async function seedBoards(host: Host) {
  for (const b of host.boards) {
    const config = buildBoard(host.pack, b);
    if (!(await host.store.get(b.id))) {
      await host.store.create({ id: b.id, pack: host.pack, title: b.title, config });
      continue;
    }
    // Compared as the file wrote it: a new pack version alone is not a changed file.
    const asFile = (c?: BoardConfig) => c && JSON.stringify({ ...c, packVersion: 0 });
    const fromFile = (await host.store.versions(b.id)).find((v) => v.source === "create" || v.source === "file");
    if (asFile(fromFile?.config) !== asFile(config)) await host.store.replaceConfig({ id: b.id, config, source: "file", summary: "changed in its board file" });
  }
}

type ChatDefault = { model?: string; effort?: string } | undefined;
type Pickable = Pick<Provider, "name" | "available" | "efforts">;

/**
 * The model a chat turn runs on: the one the client asked for, else the configured default
 * (a settings page), else the first available provider, else the first not yet probed. Asked-for
 * and default models count only when they exist and are not known to be down.
 */
export function pickChatModel<P extends Pickable>(providers: P[], asked: string | null | undefined, fallback?: ChatDefault): P | null {
  return usable(providers, asked) ?? usable(providers, fallback?.model) ?? providers.find((p) => p.available) ?? providers.find((p) => p.available === null) ?? null;
}

/** The provider of that name, unless it is known to be down. */
const usable = <P extends Pickable>(providers: P[], name: string | null | undefined) => (name ? providers.find((p) => p.name === name && p.available !== false) : undefined);

/** The board's filter selections in a query string: ?f_<field>=<value>. */
const selectionsOf = (url: URL) => Object.fromEntries([...url.searchParams].filter(([k]) => k.startsWith("f_")).map(([k, v]) => [k.slice(2), v]));

/**
 * The answer to a question asked again under the same key (turns.ts): what the first asking did, as a data part, and
 * its reply's words, with no model call. The client says the change was made instead of making it again.
 */
const recoveredStream = (outcome: TurnResult | undefined) =>
  createUIMessageStream({
    execute: ({ writer }) => {
      writer.write({ type: "data-recovered", data: outcome ?? { state: "gone" } });
      if (outcome?.reply) writeText(writer, `reply-${randomUUID()}`, outcome.reply);
      writer.write({ type: "finish" });
    },
  });

/** A whole text part, for a reply the server writes itself. */
const writeText = (writer: UIMessageStreamWriter, id: string, text: string) => {
  writer.write({ type: "text-start", id });
  writer.write({ type: "text-delta", id, delta: text });
  writer.write({ type: "text-end", id });
};

/** A round's stream without its text, which is written later, once it is known to be true. */
const withoutText = <T extends { type: string }>() =>
  new TransformStream<T, T>({
    transform(chunk, out) {
      if (!chunk.type.startsWith("text-")) out.enqueue(chunk);
    },
  });

/**
 * The first round's words once it has tried an edit, held until the reviewer has looked: written
 * out when the edit stands, dropped when a fix round replaces it, so the reply describes only the
 * board as it ends, never "I added the chart" followed by "I removed the chart I added". Words
 * before the first edit, and all of an answer to a question (no edit), stream as they are written.
 */
export function heldReply(writer: UIMessageStreamWriter) {
  let state: "streaming" | "holding" | "released" | "dropped" = "streaming";
  // Text parts begun before the hold finish as they began, so no part is left open.
  const passing = new Set<string>();
  const held: UIMessageChunk[] = [];
  const stream = new TransformStream<UIMessageChunk, UIMessageChunk>({
    transform(chunk, out) {
      if (state === "streaming" && chunk.type === "tool-output-available" && isEditResult(chunk.output)) state = "holding";
      if (chunk.type === "text-start" || chunk.type === "text-delta" || chunk.type === "text-end") {
        if (state === "streaming" && chunk.type === "text-start") passing.add(chunk.id);
        if (!passing.has(chunk.id) && state === "holding") return void held.push(chunk);
        if (!passing.has(chunk.id) && state === "dropped") return;
        if (chunk.type === "text-end") passing.delete(chunk.id);
      }
      out.enqueue(chunk);
    },
  });
  return {
    stream,
    /** True once the round has tried an edit, so its words wait for the reviewer. */
    get holding() {
      return state === "holding";
    },
    /** Words the server writes for the round (a closing summary), held with the model's while holding. */
    say(id: string, text: string) {
      if (state !== "holding") return writeText(writer, id, text);
      held.push({ type: "text-start", id }, { type: "text-delta", id, delta: text }, { type: "text-end", id });
    },
    /** The edit stands: what was held goes out, and later words pass. Does nothing once dropped. */
    release() {
      if (state === "dropped" || state === "released") return;
      state = "released";
      for (const c of held.splice(0)) writer.write(c);
    },
    /** A fix round replaces the edit: what was held, and anything still on its way, is never shown. */
    drop() {
      if (state === "released") return;
      state = "dropped";
      held.length = 0;
    },
  };
}

/** Draft version numbers as a short range for an audit line: "v3", "v3–v5". */
const draftRange = (versions: number[]) => (versions.length > 1 ? `v${versions[0]}–v${versions.at(-1)}` : `v${versions[0]}`);

/** The effort to ask for: the client's, else the configured default when it is for this model and one it takes. */
export function pickEffort(p: Pickable, asked: string | null | undefined, fallback?: ChatDefault): string | null {
  if (asked) return asked;
  return fallback?.model === p.name && fallback.effort && p.efforts?.levels.includes(fallback.effort) ? fallback.effort : null;
}

/** Who a request is under these options, rights settled: the sign-in adapter with the rights above it, or the access hook. */
export function accessOf(opts: Pick<AppOptions, "auth" | "access" | "rights">): ((req: IncomingMessage) => Promise<Principal | null>) | undefined {
  if (opts.auth && opts.access) throw new Error("createApp takes auth or access, not both");
  if (opts.auth) return withRights(opts.auth, opts.rights ?? opts.auth.rights ?? NO_RIGHTS);
  const hook = opts.access;
  return hook && (async (req) => {
    const id = await hook(req);
    return id && principalOf(id);
  });
}

export function createApp(hosts: Host[], opts: AppOptions = {}) {
  const access = accessOf(opts);
  const signOutUrl = opts.auth?.signOutUrl ?? opts.signOutUrl;
  const ledger = opts.ledger ?? usageLedger();
  // Every query a pack runs, from a board load or a chat tool, is counted against it.
  const entry = (h: Host) => ({ ...h, connector: meteredConnector(h.connector, ledger.queriesOf(h.name)), catalogue: h.catalogue ?? catalogueFrom(h.pack) });
  const byName = new Map(hosts.map((h) => [h.name, entry(h)]));
  // The hosts as they are now: setHost replaces one here and in byName, never in place, so a turn already running keeps
  // the host it started with.
  const live = [...hosts];
  const providers = opts.providers ?? [];
  // The models a turn may use (an admin's choice, else all), the roles over the deployment's, and the budget, read per turn.
  const offered = () => offeredModels(providers, opts.models?.offered?.());
  const rolesNow = () => ({ ...opts.roles, ...opts.models?.roles?.() });
  const budgetNow = () => (typeof opts.budget === "function" ? opts.budget() : opts.budget);
  const queue = opts.queue ?? localTurnGate();
  const turnLog = opts.turns ?? memoryTurnLog();
  // Saved answers refreshed on a schedule or when data changes run as their askers, from these hosts (reuse/index.ts).
  opts.reuse?.attach(prewarmTurns({ hosts: live, providers, router: opts.roles?.router, rules: (pack) => opts.language?.(pack), promptVersion: () => promptVersionFor(opts.brand?.().name), sinks: [ledger, ...(opts.usageSinks ?? [])] }), hosts.find((x) => x.pack.timeZone)?.pack.timeZone);
  // What every saved answer of a pack shares on this deployment (the kernel's ReuseBase): the pack as hosted, before any
  // caller's access narrows it, its definitions, the prompt version, the language rules and the pack's own row scope.
  const reuseBase = async (h: Host): Promise<ReuseBase> => ({ pack: h.pack, definitions: await definitionsVersion(opts.definitions, h.name, h.pack), promptVersion: promptVersionFor(opts.brand?.().name), rules: opts.language?.(h.name), scope: h.ctx.scope ?? [] });
  // At start, saved answers that can no longer be served (an earlier prompt, pack, scope or definitions) are dropped.
  if (opts.reuse) {
    const r = opts.reuse;
    void Promise.all(hosts.map(async (h) => [h.name, await reuseBase(h)] as const))
      .then((bases) => r.prune(Object.fromEntries(bases)))
      .catch((e) => opts.log?.(`reuse: could not drop stale saved answers: ${e instanceof Error ? e.message : String(e)}`));
  }
  // Transcriptions waiting for the turn they were spoken for: POST /_stt answers with a clip id, and
  // the chat request that sends the text names it, so the turn's cost includes the clip. The cost is
  // the server's own record, never a figure from the browser; a clip is claimed once, by its speaker.
  const clips = new Map<string, { user: string; records: CallRecord[]; at: number }>();
  const CLIP_TTL_MS = 60 * 60 * 1000;
  const keepClip = (user: string, records: CallRecord[]) => {
    const now = Date.now();
    for (const [id, c] of clips) if (now - c.at > CLIP_TTL_MS || clips.size > 1000) clips.delete(id);
    const id = randomUUID();
    clips.set(id, { user, records, at: now });
    return id;
  };
  const claimClips = (user: string, ids: unknown): CallRecord[] => {
    if (!Array.isArray(ids)) return [];
    const out: CallRecord[] = [];
    for (const id of ids.slice(0, 10)) {
      const c = typeof id === "string" ? clips.get(id) : undefined;
      if (!c || c.user !== user || Date.now() - c.at > CLIP_TTL_MS) continue;
      clips.delete(id as string);
      out.push(...c.records);
    }
    return out;
  };


  const audit = (e: Omit<Parameters<Audit>[0], "at">) => {
    try {
      const event = { at: new Date().toISOString(), ...e };
      opts.reuse?.noteEvent(event);
      opts.audit?.(event);
    } catch (err) {
      opts.log?.(`audit failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // Who has used this server, by tenant: the names an owner is offered to share a board with. Each pack's store
  // keeps the names that opened it, so they outlast a restart. This process notes a name once (whatever its case),
  // and at most so many per tenant, as a login proxy may name anyone.
  const seen = new Map<string, Set<string>>();
  const SEEN_PER_TENANT = 5000;
  const saw = async (who: Principal, packs: () => Host[]) => {
    const names = seen.get(who.tenant ?? "") ?? new Set<string>();
    seen.set(who.tenant ?? "", names);
    const key = who.user.toLowerCase();
    if (names.has(key) || names.size >= SEEN_PER_TENANT || who.user.length > 200) return;
    names.add(key);
    // A store that cannot take it now is asked again next time.
    await Promise.all(packs().map((h) => h.store.noteUser(who.user, who.tenant))).catch(() => names.delete(key));
  };
  // Transcripts no question claimed within the hour are recorded as abandoned, even on a quiet server.
  if (opts.telemetry) setInterval(() => void opts.telemetry?.sweep(), 60_000).unref();
  // Kept recordings past their retention or over the size cap go once a day (and at start).
  if (opts.audio) {
    void opts.audio.sweep();
    setInterval(() => void opts.audio?.sweep(), 86_400_000).unref();
  }

  // Exports running now: a few at once, one per person.
  const exports = exportSlots(() => opts.export?.concurrent ?? 0);

  // What the client needs to show the mic; null when speech is off.
  const speechInfo = () => (opts.speech?.apiKey ? { maxSeconds: opts.speech.maxSeconds ?? 60 } : null);

  /**
   * A new pack for a hosted pack name (an admin's change to the pack while the server runs): the board API, the chat and
   * refreshes of saved answers use it from the next request on, and turns already running finish on the one they began
   * with. Saved answers kept under the old pack are dropped, as at start (their key holds the pack's hash, so none is
   * served meanwhile).
   */
  async function setHost(name: string, next: Pick<Host, "pack" | "packYaml" | "connector"> & Partial<Pick<Host, "ctx">> & { catalogue?: Catalogue }) {
    const i = live.findIndex((h) => h.name === name);
    if (i < 0) throw new Error(`no pack ${name}`);
    const host: Host = { ...live[i]!, ...next, catalogue: next.catalogue };
    live[i] = host;
    byName.set(name, entry(host));
    if (opts.reuse) await opts.reuse.prune({ [name]: await reuseBase(host) }).catch((e) => opts.log?.(`reuse: could not drop stale saved answers: ${e instanceof Error ? e.message : String(e)}`));
  }

  return Object.assign(handle, { setHost });
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const { api, pack: packName, board: boardId, action } = apiRoute(req.url);
    try {
      if (opts.auth?.handle && (await opts.auth.handle(req, res, url))) return;
      if (!api) {
        if (!opts.ui) return json(res, 404, { error: "not found" });
        // With lenspack's own sign-in, a page without a session goes to sign in first.
        if (opts.auth?.signInPath && access && !(await access(req))) {
          res.writeHead(302, { location: opts.auth.signInPath(url), "cache-control": "no-store" });
          return res.end();
        }
        // The assistant's name goes in only when the deployment renamed it, so a page reads as before otherwise.
        const named = opts.brand?.();
        const page = named && named.name !== DEFAULT_BRAND_NAME ? { ...opts.page, assistant: named.name } : opts.page;
        // The page reads window.__lenspackUi before anything else runs.
        return serveStatic(opts.ui, url.pathname, res, page && ((html) => {
          html = html.replace("<head>", `<head><script>window.__lenspackUi=${scriptJson(page)}</script>`);
          return page.title ? html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(page.title)}</title>`) : html;
        }));
      }
      const who = access ? await access(req) : OPEN;
      if (!who) return json(res, 401, { error: "sign in to use this API" });
      // The deployment's users rule (policy): left out, no board, data or chat, whatever the route.
      if (!mayUse(who)) return json(res, 403, { error: NOT_TURNED_ON_MESSAGE, code: "not-turned-on" });
      // Who telemetry says asked: the role names the host signed (Superset's own), else the sign-in's.
      const asker: Asker = { user: who.user, tenant: who.tenant, roles: opts.telemetryRoles?.(req) ?? who.roles };
      // What of a pack the caller may use; null: they may not open it. An open server has one local user, who sees everything.
      const decisionFor = (h: Host, as: Principal = who) => decide(as, h.pack, { name: h.name, rules: access ? h.access : undefined, host: h.ctx });
      if (access) await saw(who, () => [...byName.values()].filter((h) => decisionFor(h)));
      // The pack's own boards first, in board-file order; then people's, latest first.
      const boardsOf = async (h: Host) => {
        const order = (b: Ownership & { id: string }) => (b.owner ? h.boards.length : Math.max(0, h.boards.findIndex((f) => f.id === b.id)));
        const listed = (await h.store.list()).filter((b) => boardRights(who, b).view);
        return listed.map((b, i) => ({ b, i })).sort((x, y) => order(x.b) - order(y.b) || x.i - y.i).map(({ b }) => ({ ...sharingShown(who, b), writable: boardRights(who, b).edit }));
      };
      if (!packName) {
        const list = await Promise.all(
          [...byName.values()].filter((h) => decisionFor(h)).map(async (h) => ({ example: h.name, title: h.pack.title, source: h.connector.kind, description: h.pack.description, boards: await boardsOf(h) })),
        );
        // Absent on an open server: there is no one to name.
        const me = access ? { user: who.user, edit: who.edit, maintain: !!who.maintain, usage: who.usage, ...(signOutUrl ? { signOut: signOutUrl } : {}) } : undefined;
        // Downloads, for those who may: the formats, and where a file stops.
        const exporting = mayExport(opts.export, who) && opts.export ? { formats: opts.export.formats, maxRows: opts.export.maxRows } : null;
        return json(res, 200, { examples: list, chat: offered().length > 0, models: offered().map(publicView), speech: speechInfo(), export: exporting, ...(me ? { me } : {}) });
      }
      // What chat has cost since the server started: for those given the usage right (maintainers, unless said otherwise), as it names every user.
      if (packName === "_usage" && req.method === "GET") {
        if (!who.usage) return json(res, 403, { error: "usage is not shown to you" });
        // The caps go with it, so whoever watches spend sees how near they are, and who is at a per-person limit or was refused today.
        return json(res, 200, usageReport(ledger, budgetNow(), opts.limits));
      }
      // The names an owner may share a board with: whoever has used a pack the caller opens, in their tenant, and
      // whoever owns a board there. Editors only, as it names people; any other name may be typed as well.
      if (packName === "_people" && req.method === "GET") {
        if (!who.edit) return json(res, 403, { error: "only editors share boards" });
        const tenant = who.tenant ?? "";
        // One entry per name whatever its case, the caller left out.
        const names = new Map<string, string>([[who.user.toLowerCase(), ""]]);
        const add = (n: string) => names.has(n.toLowerCase()) || names.set(n.toLowerCase(), n);
        for (const h of byName.values()) {
          if (!decisionFor(h)) continue;
          (await h.store.users(who.tenant)).forEach(add);
          for (const b of await h.store.list()) if (b.owner && (b.tenant ?? "") === tenant) add(b.owner);
        }
        return json(res, 200, { people: [...names.values()].filter(Boolean).sort((a, b) => a.localeCompare(b)) });
      }
      // Speech to text for the mic: a raw audio body in, the text out, for the user to check before sending.
      if (packName === "_stt") {
        // The consent notice, while recordings are kept: GET says whether this user must still acknowledge it; POST acknowledges it.
        if (boardId === "consent") {
          if (req.method === "POST") await opts.audio?.acknowledge(who.user);
          else if (req.method !== "GET") return json(res, 405, { error: "GET or POST" });
          return json(res, 200, { notice: (await opts.audio?.consentNeeded(who.user)) ?? null });
        }
        if (req.method !== "POST") return json(res, 405, { error: "POST a clip" });
        const speech = opts.speech;
        if (!speech?.apiKey) return json(res, 503, { error: "speech to text is not configured on this server" });
        // Recordings are kept and this user has not acknowledged the notice yet: nothing is recorded until they do.
        const notice = await opts.audio?.consentNeeded(who.user);
        if (notice) return json(res, 403, { error: "consent_required", notice });
        const over = overBudget(ledger, budgetNow(), who.user);
        if (over) return json(res, 429, { error: over });
        const language = url.searchParams.get("language") || undefined;
        const pack = url.searchParams.get("pack") || undefined;
        // Without a hint the model guesses the language, and a guess outside the reader's languages
        // (French heard as Persian) is useless: ?expected=en,fr,hi checks the script and retries once
        // with ?fallback; still wrong, 422 and no text.
        const expected = (url.searchParams.get("expected") ?? "").split(",").filter((l) => LANGUAGE.test(l));
        const fallback = url.searchParams.get("fallback") || undefined;
        if (fallback && !LANGUAGE.test(fallback)) return json(res, 400, { error: `bad fallback ${fallback}` });
        const sinks = [ledger, ...(opts.usageSinks ?? [])];
        let hint: string | undefined = language;
        try {
          const audio = await readBody(req, speech.maxBytes ?? 10_000_000).catch((e) => {
            throw e instanceof BodyTooLarge ? new SpeechError(413, "clip too long") : e;
          });
          let t = await transcribe(speech, audio, req.headers["content-type"], language);
          const spent: CallRecord[] = [speechRecord({ ...t, language: language ?? null, chars: t.text.length }, { user: who.user, pack })];
          recordCall(spent[0]!, sinks);
          let retried = false;
          // A hint is the reader's choice: words in another script (Persian for French) are a miss, not a transcript.
          if (language && !fitsLanguages(t.text, [language])) {
            opts.log?.(`stt: hinted ${language}, came back in ${scriptOf(t.text)} script`);
            return json(res, 422, { error: "wrong_script", language: language.split("-")[0], script: scriptOf(t.text) });
          }
          if (!language && expected.length && !fitsLanguages(t.text, expected)) {
            const first = scriptOf(t.text);
            opts.log?.(`stt: no hint, came back in ${first} script; ${fallback ? `retrying as ${fallback}` : "no fallback"}`);
            if (fallback) {
              hint = fallback;
              t = await transcribe(speech, audio, req.headers["content-type"], fallback);
              retried = true;
              spent.push(speechRecord({ ...t, language: fallback, chars: t.text.length, retried }, { user: who.user, pack }));
              recordCall(spent[spent.length - 1]!, sinks);
            }
            if (!fallback || !fitsLanguages(t.text, expected)) return json(res, 422, { error: "unsure_language", script: scriptOf(t.text), expected });
          }
          // The clip id: the chat request that sends this text names it, and the turn's cost includes the clip. It is
          // also the transcript's id in telemetry, which keeps the text to compare with what is sent.
          const clip = keepClip(who.user, spent);
          // The recording itself only when speech.keepAudio is on, and only once it was transcribed.
          const format = audioFormat(req.headers["content-type"]);
          const kept = format ? ((await opts.audio?.keep(clip, who.user, audio, format)) ?? null) : null;
          await opts.telemetry?.transcribed({
            id: clip,
            who: asker,
            pack: pack ?? null,
            model: t.model,
            languageRequested: hint ?? null,
            languageDetected: t.language,
            seconds: t.seconds,
            usd: spent.some((r) => r.usd !== null) ? Math.round(spent.reduce((s, r) => s + (r.usd ?? 0), 0) * 1e6) / 1e6 : null,
            ms: spent.reduce((s, r) => s + r.ms, 0),
            retried,
            text: t.text,
            audio: kept,
          });
          return json(res, 200, { ...t, ...(retried ? { retried, hint } : {}), clip, transcriptId: clip });
        } catch (e) {
          if (!(e instanceof SpeechError)) throw e;
          if (e.status === 502) recordCall(speechRecord({ model: speech.model(), usd: null, ms: e.ms, ok: false, error: e.message.slice(0, 300), language: hint ?? null }, { user: who.user, pack }), sinks);
          opts.log?.(`stt: ${e.message}`);
          return json(res, e.status, { error: e.message });
        }
      }
      // Client events for telemetry (feedback, a corrected transcript, an answer left early, …), each about the caller's own turn.
      if (packName === "_telemetry") {
        if (req.method !== "POST") return json(res, 405, { error: "POST an event" });
        if (!opts.telemetry) return json(res, 404, { error: "telemetry is off on this server" });
        let body: unknown;
        try {
          body = await read(req, 8_000);
        } catch (e) {
          return json(res, e instanceof BodyTooLarge ? 413 : 400, { error: e instanceof BodyTooLarge ? "event too large" : "body must be JSON" });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "body must be a JSON object" });
        const r = await opts.telemetry.event(asker, body as Record<string, unknown>);
        return r.ok ? json(res, 202, { ok: true, recorded: r.recorded }) : json(res, r.status, { error: r.error });
      }
      const host = byName.get(packName);
      // Every write this request makes goes through the host's guard (the deployment's tab rules), the chat's included.
      const guard = host ? opts.boardGuard?.(req, who) : undefined;
      const h = host && guard ? { ...host, store: guardedStore(host.store, guard) } : host;
      // On a board, what the host lets the caller read there only (a Superset dashboard role) is read there too.
      const d = h ? decide(who, h.pack, { name: h.name, rules: access ? h.access : undefined, host: h.ctx, board: boardId }) : null;
      // Another tenant's pack is refused outright, not hidden, when nothing else keeps it from the caller.
      if (h && !d && otherTenant(who, h.ctx) && decisionFor(h, { ...who, tenant: h.ctx.tenant })) {
        audit({ user: who.user, pack: packName, action: "open", outcome: "denied", detail: "tenant" });
        return json(res, 403, { error: "this pack belongs to another tenant" });
      }
      // A pack the caller may not open looks the same as one that is not there.
      if (!h || !d) return json(res, 404, { error: "no such pack" });
      // Everything the caller is shown of the pack's vocabulary leaves out what they may not use;
      // every board config they are sent keeps a hidden key's filter, not its value (d.board).
      const catalogue = d.catalogue(h.catalogue);
      const shown = d.board;
      // A board as the caller is sent it: who else it is shared with is its owner's to know.
      const told = <B extends Parameters<typeof shown>[0] & Ownership>(b: B) => sharingShown(who, shown(b));
      // The decided scope narrows every query; hidden keys are refused in resolution, on every path.
      const gone = h.unavailable?.();
      const ctx = gone?.size ? { ...d.ctx, unavailable: gone } : d.ctx;
      const run = { pack: h.pack, connector: h.connector, ctx };
      // The host keeps every measure from the caller: said up front (the chat panel shows it before anything is asked).
      const notice = d.notice ? { accessNotice: d.notice } : {};
      // Everything but reading changes a board: those need the edit right.
      const writes = req.method !== "GET" && req.method !== "HEAD";
      // A read-only caller may still talk to the chat: its edit tools refuse with who.readOnly.
      const readOnlyChat = !!who.readOnly && req.method === "POST" && action === "chat";
      if (writes && !who.edit && !readOnlyChat) {
        audit({ user: who.user, pack: packName, board: boardId, action: `${req.method} ${action ?? boardId ?? ""}`.trim(), outcome: "denied" });
        return json(res, 403, { error: who.readOnly ?? "you may view these boards but not change them" });
      }
      if (!boardId) return json(res, 200, { example: h.name, pack: h.pack.pack, title: h.pack.title, source: h.connector.kind, description: h.pack.description, instructions: h.pack.instructions, boards: await boardsOf(h), catalogue, ...notice });
      // The pack file defines every key: not for a caller some are hidden from.
      if (boardId === "pack") return d.hidden.size ? json(res, 403, { error: "the pack file is not shown to you" }) : json(res, 200, { yaml: h.packYaml });
      // Compile one query without running it: the real native query, or the
      // real refusal.
      if (boardId === "explain" && req.method === "GET") {
        try {
          const query = querySchema.parse(JSON.parse(url.searchParams.get("q") ?? "{}"));
          const e = await explain(query, run);
          // The compiled statement reads like the pack file, which such a caller is not shown either.
          if (!showsStatement(d.ctx)) return json(res, 200, { ok: true, source: h.connector.kind, entities: e.entities, approximate: e.approximate });
          return json(res, 200, { ok: true, source: h.connector.kind, sql: e.text, native: e.text, entities: e.entities, approximate: e.approximate });
        } catch (e) {
          if (e instanceof ResolveError) return json(res, 200, { ok: false, code: e.code, error: e.message, nearest: e.nearest, key: e.key });
          return json(res, 200, { ok: false, code: "INVALID", error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
        }
      }
      // A new board, the caller's: empty, or from a config. Temporary ones are
      // for previews and evals, deleted after.
      if (boardId === "boards" && req.method === "POST") {
        const body = (await read(req)) as { config?: unknown; title?: string; temporary?: boolean };
        const config = body.config === undefined ? emptyBoard(h.pack, body.title ?? "Untitled board") : boardConfigSchema.parse(body.config);
        const board = await h.store.create({ id: randomId(body.temporary ? "tmp" : "b"), pack: h.pack, title: body.title ?? config.title, config, owner: who.user, tenant: who.tenant });
        audit({ user: who.user, pack: packName, board: board.id, action: "create", outcome: "ok" });
        return json(res, 200, { id: board.id, version: board.version });
      }
      const board = await h.store.get(boardId);
      // A board the caller may not see looks the same as one that is not there.
      const rights = board ? boardRights(who, board) : { view: false, edit: false };
      if (!board || !rights.view) return json(res, 404, { error: "no such board" });
      // Anything the caller can see, they can make their own.
      if (req.method === "POST" && action === "copy") {
        const body = (await read(req)) as { title?: string };
        // The board as the caller is shown it, so a value they may not see is not stored under their name. Checked
        // like any board, so a long or odd title cannot store one that will not load.
        const config = boardConfigSchema.parse({ ...shown(board).config, title: body.title ?? `${board.config.title.slice(0, 150)} (copy)` });
        const copy = await h.store.create({ id: randomId("b"), pack: h.pack, title: config.title, config, owner: who.user, tenant: who.tenant });
        audit({ user: who.user, pack: packName, board: copy.id, action: "copy", outcome: "ok", detail: `from ${boardId}` });
        return json(res, 200, { id: copy.id, version: copy.version });
      }
      // A board policy makes read-only for a stated reason (the edit scope) may still be asked about in the chat.
      if (writes && !rights.edit && !readOnlyChat && !(rights.readOnly && req.method === "POST" && action === "chat")) {
        audit({ user: who.user, pack: packName, board: boardId, action: `${req.method} ${action ?? ""}`.trim(), outcome: "denied", detail: rights.readOnly ? "edit scope" : board.owner ? "owner" : "pack board" });
        return json(res, 403, { error: rights.readOnly ?? (board.owner ? `This board is ${board.owner}'s: save a copy to change it` : "This is the pack's own board: save a copy to change it") });
      }
      if (req.method === "DELETE" && !action) {
        if (!board.owner) return json(res, 403, { error: "The pack's own boards come from its board files and are not deleted here" });
        await h.store.delete(boardId);
        audit({ user: who.user, pack: packName, board: boardId, action: "delete", outcome: "ok" });
        return json(res, 200, { deleted: boardId });
      }
      switch (`${req.method} ${action ?? ""}`) {
        case "GET ": {
          // ?include=data,options: everything the first paint needs, in one
          // response, instead of a board request followed by two more.
          const include = new Set((url.searchParams.get("include") ?? "").split(",").filter(Boolean));
          const mine = rights.edit;
          if (include.size === 0) return json(res, 200, { board: told(board), catalogue, writable: mine, ...notice });
          const [data, options] = await Promise.all([
            include.has("data") ? resolveBoard(board.config, run) : undefined,
            include.has("options")
              ? Promise.all(board.config.filters.filter((f) => f.type !== "host" && f.type !== "daterange").map(async (f) => [f.field, await dimensionValues(f.field, run)] as const)).then(Object.fromEntries)
              : undefined,
          ]);
          return json(res, 200, { board: told(board), catalogue, writable: mine, ...notice, ...(data ? { data } : {}), ...(options ? { options } : {}) });
        }
        case "GET data":
          return json(res, 200, await resolveBoard(board.config, run, selectionsOf(url)));
        case "GET page": {
          // One page of one table of rows, under the same selections as the board.
          try {
            return json(res, 200, await widgetPage(board.config, url.searchParams.get("widget") ?? "", Number(url.searchParams.get("page") ?? 0), run, selectionsOf(url)));
          } catch (e) {
            if (e instanceof ResolveError) return json(res, 400, { error: e.message, code: e.code });
            throw e;
          }
        }
        case "GET options":
          return json(res, 200, await dimensionValues(url.searchParams.get("field") ?? "", run));
        // A download: ?widget=<id> with the board's selections (f_<field>), or ?q=<query> (a chat answer's, with
        // ?now= the time it ran at); ?format=csv|xlsx. The caller's scope and hidden keys apply as to any query.
        case "GET export":
          return exportData(res, url, h, board.config, boardId, who, ctx);
        // The questions asked most on this board by people with the caller's access: the chat's suggestion chips.
        case "GET suggestions":
          return json(res, 200, { suggestions: (await opts.reuse?.suggestions({ board: boardId, pack: h.name, scope: ctx, lang: url.searchParams.get("lang") })) ?? [] });
        case "GET versions":
          return json(res, 200, (await h.store.versions(boardId)).map(shown));
        // What a chat turn did, by the key its client sent, with the board's version now: how the chat finds out whether
        // a turn whose reply was cut off changed the board. Only the asker's own turns on this board are found.
        case "GET turn": {
          const key = turnKeyOf(url.searchParams.get("key"));
          const turn = key ? turnLog.get({ user: who.user, board: boardId, key }) : undefined;
          return json(res, turn ? 200 : 404, { version: board.version, ...(turn ? { turn } : { error: "no such turn" }) });
        }
        case "POST ops": {
          const body = (await read(req)) as { ops: unknown[]; view?: unknown };
          const ops = body.ops.map((o) => opSchema.parse(o)) as BoardOp[];
          // The tab the caller has open, on a host layout with tabs: where a new widget goes when its placement names no other.
          const view = viewFrom(body.view);
          const checked = checkOps(ops, h.pack, { ctx, capabilities: h.connector.capabilities });
          if (!checked.ok) {
            audit({ user: who.user, pack: packName, board: boardId, action: "ops", outcome: "refused", detail: checked.error });
            return json(res, 200, checked);
          }
          const patched = await h.store.patch({ id: boardId, ops, catalogue, source: "ops", ...(view ? { view } : {}) });
          audit({ user: who.user, pack: packName, board: boardId, action: "ops", outcome: "ok", detail: ops.map((o) => o.op).join(",") });
          return json(res, 200, patched.ok ? { ...patched, board: shown(patched.board) } : patched);
        }
        case "POST layout": {
          const body = (await read(req)) as { layout: BoardOp[]; summary?: unknown };
          const config = { ...board.config, layout: body.layout as never };
          // What the drag did, in the words its widget is known by: the client's
          // own line ("moved “X”"), else what the layouts differ by. One line, short.
          const said = typeof body.summary === "string" ? body.summary.replace(/\s+/g, " ").trim().slice(0, 200) : "";
          const summary = said || describeChanges(board.config, config).join(", ").slice(0, 200) || undefined;
          const saved = await h.store.replaceConfig({ id: boardId, config, ...(summary ? { summary } : {}) });
          audit({ user: who.user, pack: packName, board: boardId, action: "layout", outcome: "ok" });
          return json(res, 200, shown(saved));
        }
        case "POST share": {
          if (!board.owner) return json(res, 403, { error: "The pack's own boards are everyone's already" });
          const to = sharingFrom(await read(req), board);
          if (typeof to === "string") return json(res, 400, { error: to });
          const shared = await h.store.share(boardId, to);
          const anyone = to.everyone || to.people.length > 0;
          audit({ user: who.user, pack: packName, board: boardId, action: anyone ? "share" : "unshare", outcome: "ok", detail: `everyone ${to.everyone ? "yes" : "no"}, ${to.people.length} by name` });
          if (anyone) await opts.telemetry?.event({ ...asker, board: boardId, pack: packName }, { type: "board-shared" });
          return json(res, 200, shown(shared));
        }
        case "POST revert": {
          const body = (await read(req)) as { version: number };
          const reverted = await h.store.revertTo(boardId, body.version);
          audit({ user: who.user, pack: packName, board: boardId, action: "revert", outcome: "ok", detail: `to v${body.version}` });
          return json(res, 200, shown(reverted));
        }
        case "POST chat":
          // Nothing to answer from: no model is asked.
          if (d.notice) {
            audit({ user: who.user, pack: packName, board: boardId, action: "chat", outcome: "denied", detail: "no data available to this user" });
            return json(res, 403, { error: d.notice });
          }
          audit({ user: who.user, pack: packName, board: boardId, action: "chat", outcome: "ok" });
          {
            // A question let through the per-person limits holds a place in today's quota until the turn says whether it
            // reached the model; any way out before that (a saved answer, a full queue, an error) gives the place back.
            const held: { place?: LimitPlace } = {};
            try {
              return await chat(req, res, url, { ...h, pack: d.pack(), catalogue, ctx }, shown(board).config, board.version, boardId, who.user, rights.edit ? undefined : (rights.readOnly ?? who.readOnly), asker, { admin: adminRights(who).administer, held });
            } finally {
              held.place?.release();
            }
          }
      }
      return json(res, 404, { error: "not found" });
    } catch (e) {
      // A write the host's guard refuses (the tab rules) is a refusal, not a failure.
      return json(res, e instanceof RefusedWrite ? 403 : 500, { error: e instanceof Error ? e.message : String(e) });
    }
  };

  async function exportData(res: ServerResponse, url: URL, h: Host, config: BoardConfig, boardId: string, who: Principal, ctx: Ctx) {
    const settings = opts.export;
    const base = { user: who.user, pack: h.name, board: boardId, action: "export" };
    if (!settings || !mayExport(settings, who)) {
      audit({ ...base, outcome: "denied" });
      return json(res, 403, { error: settings ? "Exports are not open to you on this server" : "Exports are off on this server" });
    }
    const format = (url.searchParams.get("format") ?? "csv") as ExportFormat;
    if (!settings.formats.includes(format)) return json(res, 400, { error: `format is one of ${settings.formats.join(", ")}` });
    const widget = url.searchParams.get("widget");
    const selections = selectionsOf(url);
    const at = url.searchParams.get("now");
    const now = at ? new Date(at) : null;
    if (now && Number.isNaN(now.getTime())) return json(res, 400, { error: "now is an ISO time" });
    const run = { pack: h.pack, connector: h.connector, ctx: now ? { ...ctx, now } : ctx };
    let query: Query;
    try {
      query = widget ? widgetQuery(config, widget, run, selections) : querySchema.parse(JSON.parse(url.searchParams.get("q") ?? "null"));
    } catch (e) {
      return json(res, 400, { error: e instanceof ResolveError ? e.message : "say what to export: ?widget=<id>, or ?q=<query>" });
    }
    const title = (widget ? config.widgets[widget]?.title : url.searchParams.get("title")?.slice(0, 120)) || config.title;
    const release = exports.take(who.user);
    if (typeof release === "string") {
      audit({ ...base, outcome: "refused", detail: "busy" });
      return json(res, 429, { error: release });
    }
    const filters = Object.fromEntries(Object.entries(selections).filter(([, v]) => v));
    const about: [string, string][] = [["Board", config.title], ...(widget ? ([["Widget", title]] as [string, string][]) : []), ...Object.entries(filters).map(([k, v]) => [`Filter: ${h.pack.dimensions.find((d) => d.key === k)?.label ?? k}`, v] as [string, string])];
    const what = { ...(widget ? { widget } : { query: describeExport(query, h.pack, settings.maxRows, now ?? undefined).slice(0, 500) }), ...(Object.keys(filters).length ? { filters } : {}) };
    try {
      const r = await streamExport(res, { query, run, format, settings, title, rowCap: h.rowCap, about });
      // No row data here: what was exported, how much, and how it ended.
      audit({ ...base, outcome: r.stopped === "error" ? "refused" : "ok", detail: `${format}, ${r.rows} rows${r.capped ? ", capped" : ""}${r.stopped ? `, stopped (${r.stopped})` : ""}`, export: { ...what, format, rows: r.rows, capped: r.capped, ...(r.stopped ? { stopped: r.stopped } : {}), ms: r.ms } });
    } catch (e) {
      // Before anything was sent: the first page was refused, or the source failed.
      const refused = e instanceof ResolveError;
      audit({ ...base, outcome: "refused", detail: `${format}: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`, export: { ...what, format, rows: 0, capped: false } });
      if (!res.headersSent) return json(res, refused ? 400 : 502, { error: e instanceof Error ? e.message.slice(0, 300) : String(e) });
      res.destroy();
    } finally {
      release();
    }
  }

  // Everything the chat model and the reviewer read of the board is as the caller is shown it (shownConfig, from h.ctx):
  // the prompt, the summaries before and after, and the tools' results.
  async function chat(req: IncomingMessage, res: ServerResponse, url: URL, h: Host & { catalogue: Catalogue }, config: BoardConfig, startVersion: number, boardId: string, user: string, readOnly?: string, asker: Asker = { user, roles: [] }, limit: { admin: boolean; held: { place?: LimitPlace } } = { admin: false, held: {} }) {
    const started = Date.now();
    const fallback = opts.chatDefault?.();
    const models = offered();
    const roles = rolesNow();
    const builderModel = pickChatModel(models, url.searchParams.get("model"), fallback);
    if (!builderModel) return json(res, 503, { error: "Chat is not configured on this server (LENSPACK_LLM_PROVIDERS)" });
    if (builderModel.available === false) return json(res, 503, { error: `${builderModel.name} is unavailable: ${builderModel.error}` });
    // ?effort= is for the chosen model; one without an effort setting ignores it.
    let effort: string | undefined;
    try {
      effort = effortFor(builderModel, pickEffort(builderModel, url.searchParams.get("effort"), fallback));
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
    // Before any model call: a paid key behind a public demo stops at the cap, not at the invoice.
    const over = overBudget(ledger, budgetNow(), user);
    if (over) {
      audit({ user, pack: h.name, board: boardId, action: "chat", outcome: "denied", detail: "budget" });
      return json(res, 429, { error: over });
    }
    // Roles. The builder is small and fast by default; the reviewer and the
    // escalation model (used for the fix round) can be larger. ?review=off
    // disables review.
    const reviewWanted = url.searchParams.get("review");
    const reviewer = reviewWanted === "off" || opts.review?.() === false ? null : (usable(models, reviewWanted) ?? usable(models, roles.reviewer) ?? builderModel);
    const escalate = usable(models, url.searchParams.get("escalate")) ?? usable(models, roles.escalate) ?? builderModel;
    // With a reviewer, the turn edits a staged copy of the board: its changes are saved when the
    // turn ends, and not at all if the reviewer still finds them misleading after one fix round.
    // Without one, every edit is saved as it is made.
    const staged = reviewer ? stagedStore(h.store, boardId) : null;
    const store = staged ?? h.store;
    // The admin's definitions (instruction lines, hints, synonyms, definitions) merged into the pack for this turn,
    // read now so a change made in the admin panel applies to the next question.
    const defs = opts.definitions;
    const merged = defs ? await defs.apply(h.name, h.pack, h.catalogue) : { pack: h.pack, catalogue: h.catalogue };
    const pack = merged.pack;
    const turnCatalogue = merged.catalogue;
    const clarifying = !!defs?.clarify();
    const defsVersion = await definitionsVersion(defs, h.name, h.pack);
    // since: the board's version when this conversation's last turn ended, so
    // the model is told what the user changed by hand in between.
    const body = (await read(req)) as { messages: UIMessage[]; since?: unknown; language?: unknown; uiLanguage?: unknown; speech?: unknown; quickReply?: unknown; fresh?: unknown; selections?: unknown; transcriptIds?: unknown; client?: unknown; view?: unknown; turnKey?: unknown };
    // The client's key for this question (@lenspack/agent turns.ts). The same key again is the same question asked
    // again, as Retry does after a reply was cut off: it is answered from what the first asking did, never run twice.
    const turnKey = turnKeyOf(body.turnKey);
    const turnScope = turnKey ? { user, board: boardId, key: turnKey } : null;
    if (turnScope && !turnLog.begin(turnScope, startVersion)) {
      const outcome = await turnLog.settled(turnScope, 120_000);
      audit({ user, pack: h.name, board: boardId, action: "chat-turn", outcome: "ok", detail: JSON.stringify({ replayed: turnKey, state: outcome?.state ?? "gone", from: outcome?.from, to: outcome?.to }) });
      return respond(res, recoveredStream(outcome));
    }
    // The per-person limits (docs/features/limits.md), before any model or data call and after a repeated asking (above),
    // which is not a new question. Policy decides (decideQuestion), from the counts kept here; the reply says which
    // limit and when it frees up, in the reader's language (the one picked, else the panel's, else the browser's).
    if (opts.limits) {
      const let_ = opts.limits.admit({ user, admin: limit.admin });
      if (!let_.ok) {
        // Nothing ran: the same key asked again later is a new try, not this refusal replayed.
        if (turnScope) turnLog.end(turnScope, { from: startVersion, to: startVersion, failed: true });
        audit({ user, pack: h.name, board: boardId, action: "chat", outcome: "denied", detail: `limit: ${let_.limit} (${let_.max}); free in ${let_.retryAfterSeconds} s` });
        const lang = limitLanguage(body.language, body.uiLanguage, req.headers["accept-language"]);
        return json(res, 429, { error: limitMessage(let_, lang), code: "limit", limit: let_.limit, max: let_.max, retryAfterSeconds: let_.retryAfterSeconds, freeAt: let_.freeAt }, { "retry-after": String(let_.retryAfterSeconds) });
      }
      limit.held.place = let_.place;
    }
    // Ends this turn's record: the board's version now, and what changed since the turn started, as the asker is shown it.
    // What it queried goes in too (earlier.ts): a later turn of the conversation is told what this reply was based on.
    const endTurn = async (reply: string | undefined, failed: boolean, made: readonly DataCall[] = []) => {
      if (!turnScope) return;
      const now = await h.store.get(boardId).catch(() => undefined);
      const to = now?.version ?? startVersion;
      const queried = queriedLines(made, h.pack);
      turnLog.end(turnScope, { from: startVersion, to, ...(now && to > startVersion ? { changes: widgetChanges(config, shownConfig(now.config, h.ctx)) } : {}), ...(reply ? { reply } : {}), ...(failed ? { failed } : {}), ...(queried.length ? { queries: queried } : {}) });
    };
    const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
    const instruction = (lastUser?.parts ?? []).map((p) => ("text" in p ? (p as { text: string }).text : "")).join(" ").trim();
    // A quick reply picked under a clarifying question: counted against that reading in the open-questions log.
    const quickReply = quickReplyOf(body.quickReply);
    if (quickReply && defs) await defs.choose(h.name, quickReply.question, quickReply.option);
    // What this turn costs: every model call made in its scope, the queries its tools run, and the
    // transcriptions the question was spoken through (already recorded when they ran; counted here, not again).
    const calls: CallRecord[] = claimClips(user, body.speech);
    const queries = emptyQueryMeter();
    // Every query this turn sends, counted (the meter) and capped (query safety: one question cannot fan out without end).
    const perTurn = opts.queriesPerTurn?.();
    const turnConnector = perTurn ? budgetedConnector(meteredConnector(h.connector, queries), perTurn.max, perTurn.message) : meteredConnector(h.connector, queries);
    // The answer card (kernel/agent answer.ts), from the data calls the tools make; policy decides what it shows.
    const shown = answerView(h.ctx, opts.explain?.());
    const name = opts.brand?.().name;
    // The viewer's dashboard selections (?f_<field>= or the body's), through policy: only fields of the pack this caller
    // may use. One on any other field is dropped before anything reads it (the card, saved answers, telemetry).
    const viewer = viewerSelections({ ...selectionsOf(url), ...selectionsFrom(body.selections) }, h.pack, h.ctx);
    const selections = viewer.selections;
    const card = shown && answerCard({ ...shown, pack, dialect: h.connector.kind, selections, unusedSelections: viewer.dropped, assistant: name });
    // Every data call the turn makes, for its record (endTurn), whether or not the card is shown.
    const dataCalls: DataCall[] = [];
    const onData = (e: DataCall) => {
      dataCalls.push(e);
      card?.onData(e);
    };
    // Where the viewer is on the host's page (the tab they have open), as the host page said; the tab names come from the store.
    const turnView = viewFrom(body.view);
    let tabs = (await h.store.tabs?.(boardId).catch(() => [])) ?? [];
    // A host dashboard none of whose charts reads the pack's data: the prompt says so (kernel/agent unconnected.ts).
    let unconnected = (await h.store.unconnected?.(boardId).catch(() => false)) ?? false;
    const turnId = randomUUID();
    const scope = { user, pack: h.name, board: boardId, turn: turnId, sinks: [ledger, ...(opts.usageSinks ?? [])], collect: calls };
    // A staged edit is a draft until the turn ends: its audit line says so, and the turn's
    // chat-save line says which versions were saved, if any.
    const personal = opts.personal?.(req, { user, pack: h.name, boardId, readOnly });
    // The tab rules: tools, the check before each edit, and what the prompt says about each tab.
    const tabPort = await opts.tabs?.(req, { user, pack: h.name, boardId, readOnly }).catch(() => undefined);
    const tabRules = tabPort ? await tabPort.describe(config).catch(() => "") : "";
    const tools = toVercelAI([
      ...boardTools({ pack, connector: turnConnector, store, boardId, ctx: h.ctx, proposals: h.proposals, readOnly, held: !!staged, personal, onData, view: turnView, ...(tabPort ? { tabs: tabPort } : {}),
        onEdit: (e) => audit({ user, pack: h.name, board: boardId, action: "chat-edit", outcome: e.outcome, detail: `${e.ops.join(",") || "edit"}${e.version !== undefined ? ` → ${e.held ? "draft " : ""}v${e.version}` : ""}${e.error ? `: ${e.error.slice(0, 200)}` : ""}` }) }),
      ...(clarifying && defs ? [clarifyTool({ note: (n) => defs.note(h.name, n), question: instruction })] : []),
    ]);
    const since = typeof body.since === "number" && Number.isInteger(body.since) && body.since < startVersion ? body.since : null;
    const view = (c: BoardConfig) => shownConfig(c, h.ctx);
    const history = await h.store.versions(boardId);
    const changes = since === null ? [] : changesSince(history, since);
    // Widgets taken off the board in the last week, by anyone, the chat included: a page opened before can still show one.
    const removed = recentRemovals(history.map((v) => ({ ...v, config: view(v.config) })), { limit: 5, since: new Date(Date.now() - 7 * 86_400_000) });
    const picked = typeof body.language === "string" && (body.language === "auto" || LANGUAGE.test(body.language)) ? body.language : undefined;
    // On auto, the latest message's language is named when its words say so, so the reply follows it, not the chat so far.
    const latest = !picked || picked === "auto" ? messageLanguage(instruction) : null;
    const language = opts.language || picked ? { ...opts.language?.(h.name), reply: picked ?? null, ...(latest ? { latest } : {}) } : undefined;
    const access = accessNote(h.ctx);
    const recent = recentTurns(body.messages, (typeof opts.historyTurns === "function" ? opts.historyTurns() : opts.historyTurns) ?? 8);
    const modelMessages = await convertToModelMessages(recent);
    // The earlier replies the model reads, often words only: what each was based on, from this user's own turn records
    // on this board (@lenspack/agent earlier.ts), and that the calls behind them are not shown.
    const earlier = earlierRepliesText(recent, (key) => turnLog.get({ user, board: boardId, key }));
    // The deployment's row scope (the host's, not this caller's own): what every figure covers, said when a figure is 0.
    const rowScope = h.ctx.scope;
    let system = systemParts(pack, turnCatalogue, config, h.ctx.now, changes, language, { clarify: clarifying, access, layout: tabsText(tabs, turnView) + tabRules + unconnectedText(unconnected, !!readOnly), name, removed, readOnly, copy: !!personal?.offersCopy, earlier, scope: rowScope });
    // No reply line in a script this user neither wrote in nor picked (Latin always passes): reply-script.ts.
    const replyGuard = keepReplyScripts(replyScripts(userTexts(body.messages), picked));
    let before = summarise(config);
    // Telemetry (@lenspack/agent): the turn's hooks, called below where each thing happens. Null while it is off.
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    const entityOf = new Map([...h.pack.dimensions, ...h.pack.measures].flatMap((x) => (x.entity ? [[x.key, x.entity] as const] : [])));
    const tel = await opts.telemetry?.begin({
      turnId,
      who: asker,
      board: boardId,
      pack: h.name,
      question: instruction,
      transcriptIds: [...new Set([...strings(body.speech), ...strings(body.transcriptIds)])],
      newConversation: body.messages.filter((m) => m.role === "user").length <= 1,
      languagePicked: picked ?? null,
      client: body.client,
      selections,
      builder: builderModel.name,
      effort: effort ?? null,
      readOnly: !!readOnly,
      datasetOf: (k) => {
        const e = entityOf.get(k);
        return e && (opts.telemetryDataset?.(e) ?? e);
      },
      startedAt: started,
    });
    // The turn's id reaches the client in a header (set now: a queued turn's headers go out with its place) and a stream part.
    if (tel) res.setHeader("x-lenspack-turn", turnId);


    // A question answered before, by someone with the same access, on the same pack and board: answered from the
    // saved plan without the agent (reuse/, docs/features/saved-answers.md). "Ask fresh" (fresh: true) always runs the agent.
    // The viewer's dashboard filter selections are part of what is asked (?f_<field>= or the body's selections).
    const reuseTurn: ReuseTurn = { packName: h.name, pack, board: boardId, config, ctx: h.ctx, connector: turnConnector, store: h.store, proposals: h.proposals, question: instruction, firstTurn: body.messages.filter((m) => m.role === "user").length <= 1, picked, rules: opts.language?.(h.name), selections, ...(turnView ? { view: turnView } : {}), promptVersion: promptVersionFor(name), readOnly, copy: !!personal?.offersCopy, fresh: body.fresh === true, builder: builderModel.name, small: smallModel(models, { router: roles.router, builder: builderModel.name, meter: scope }), spentUsd: () => calls.reduce((n, c) => n + (c.usd ?? 0), 0), examples: h.pack.examples, ...(opts.reuse ? { base: await reuseBase(byName.get(h.name) ?? h) } : {}) };
    // Its own answer card: a replay that gives up part-way leaves nothing in the full turn's.
    const savedCard = shown && answerCard({ ...shown, pack, dialect: h.connector.kind, selections, unusedSelections: viewer.dropped, assistant: name });
    const savedRead: DataCall[] = [];
    // Not on a board whose data isn't connected: that answer must start by saying so, which only the full turn does.
    const reused = unconnected ? undefined : await opts.reuse?.serve({ ...reuseTurn, onData: (e) => (savedRead.push(e), savedCard?.onData(e)), onEdit: (e) => audit({ user, pack: h.name, board: boardId, action: "chat-edit", outcome: e.outcome, detail: `saved plan: ${e.ops.join(",")}${e.version !== undefined ? ` → v${e.version}` : ""}` }) }).catch(async (e) => {
      await endTurn(undefined, true);
      throw e;
    });
    if (reused) {
      await endTurn(reused.reply, false, savedRead);
      const cost = turnCost(calls, queries);
      const summary = turnSummary(cost);
      ledger.turn({ user, pack: h.name }, cost);
      audit({ user, pack: h.name, board: boardId, action: "chat-turn", outcome: "ok", detail: JSON.stringify({ builder: "saved answer", queueMs: 0, reuse: { tier: reused.tier, entry: reused.entry.id, savedUsd: reused.savedUsd, dataAsOf: reused.dataAsOf, ...(reused.why ? { how: reused.why } : {}) }, instruction: instruction.slice(0, 2000), answer: reused.reply.slice(0, 2000), ...summary, cost }) });
      tel?.mark({ reuse: reused.tier, queueMs: 0 });
      return respond(res, createUIMessageStream({ execute: ({ writer }) => {
        if (tel) writer.write(tel.part());
        for (const c of savedChunks(reused)) writer.write(c);
        const answered = savedCard?.record();
        if (answered) writer.write({ type: "data-answer-card", data: answered });
        writer.write({ type: "data-usage", data: { ...cost, summary } });
        writer.write({ type: "finish" });
        tel?.ended({ cost });
      } }), tel);
    }

    // A model turn waits for a place (and an edit for the edit before it on this board), told its place meanwhile (queue.ts).
    const place = await waitForTurn(res, queue, { board: boardId, edit: (!readOnly || !!tabPort?.playground) && looksLikeEdit(instruction), name }).catch(async (e) => {
      await endTurn(undefined, true);
      throw e;
    });
    if (!place) {
      await endTurn(undefined, true);
      tel?.failed("busy");
      tel?.ended({ cost: turnCost(calls, queries) });
      await tel?.record();
      return audit({ user, pack: h.name, board: boardId, action: "chat", outcome: "denied", detail: "busy" });
    }
    // The question goes to the model: it counts against today's quota (a saved answer above, or a full queue, does not).
    limit.held.place?.charge();
    tel?.mark({ queueMs: place.queueMs });
    if (place.boardWaited) {
      // The edit before this one may have changed the board: read it as that edit left it.
      const now = await h.store.get(boardId);
      if (now && now.version !== startVersion) {
        config = view(now.config);
        startVersion = now.version;
        tabs = (await h.store.tabs?.(boardId).catch(() => [])) ?? [];
        unconnected = (await h.store.unconnected?.(boardId).catch(() => false)) ?? false;
        system = systemParts(pack, turnCatalogue, config, h.ctx.now, changes, language, { clarify: clarifying, access, layout: tabsText(tabs, turnView) + tabRules + unconnectedText(unconnected, !!readOnly), name, removed, readOnly, copy: !!personal?.offersCopy, earlier, scope: rowScope });
        before = summarise(config);
        reuseTurn.config = config;
      }
    }

    // One more call to a builder with tools off, for the words a turn ends with when its tool
    // loop could not supply them. Empty when the call fails or says nothing.
    const toolsOff = async (role: "build" | "escalate", builder: Provider, roundEffort: string | undefined, history: ModelMessage[], prompt: string) => {
      try {
        const r = withMeter({ role, effort: roundEffort }, () => {
          const call = shapeCall(builder, { system, messages: [...history, { role: "user", content: prompt }], tools: tools as ToolSet, effort: roundEffort });
          return streamText({ model: builder.languageModel, ...call, toolChoice: "none", stopWhen: stepCountIs(1), experimental_transform: replyGuard });
        });
        return (await r.text).trim();
      } catch {
        return "";
      }
    };

    // The summary a turn ends with when the step cap stopped its tool loop before the model
    // said anything. When the call fails or says nothing, a plain line from the board's
    // versions takes its place, so no edit ends in silence.
    const closingSummary = async (role: "build" | "escalate", builder: Provider, roundEffort: string | undefined, history: ModelMessage[], refused: string[]) => {
      const versions = (await store.versions(boardId)).filter((v) => v.version > startVersion).reverse();
      const now = summarise(view((await store.get(boardId))!.config));
      // The summary is grounded in the board itself, start of turn against now, so it cannot
      // mistake the last tool error for the outcome.
      const text = await toolsOff(role, builder, roundEffort, history, `${CLOSING_PROMPT}\n\nBoard at the start of this turn:\n${before}\n\nBoard now${versions.length ? "" : " (unchanged)"}:\n${now}`);
      if (text) return text;
      const left = refused.length ? ` Not done: ${[...new Set(refused)].join("; ")}.` : "";
      return versions.length
        ? `I ran out of steps before finishing. Changed so far: ${versions.map((v) => v.summary).join("; ")}.${left}`
        : `I ran out of steps before finishing, and the board is unchanged.${left}`;
    };

    const review = async (writer: UIMessageStreamWriter, reviewer: Provider, refusals: string[]): Promise<Review> => {
      const current = (await store.get(boardId))!;
      const receipt = (await store.versions(boardId)).filter((v) => v.version > startVersion).map((v) => `v${v.version} ${v.summary}`).reverse().join("\n");
      const beat = setInterval(() => writer.write({ type: "data-status", data: { phase: "reviewing" }, transient: true }), 10_000);
      try {
        // The reviewer keeps its own configuration, effort included.
        return await withMeter({ role: "review", effort: effortFor(reviewer) }, () => reviewTurn(reviewer, { catalogue: catalogueText(pack, turnCatalogue), instructions: pack.instructions, instruction, before, after: summarise(view(current.config)), receipt, refusals, readings: clarifying }));
      } catch (e) {
        return unavailable(`review skipped: ${(e instanceof Error ? e.message : String(e)).slice(0, 80)}`);
      } finally {
        clearInterval(beat);
      }
    };

    // Build, review, and when the reviewer finds a misleading change, one fix round and a
    // second review — all in one response stream. The reviewer's findings go out as a data part
    // for tools that want them; the person reads the outcome in the reply.
    const stream = withRetryWindow(queue.settings().maxWaitSeconds * 1000, () => createUIMessageStream({
      execute: ({ writer }) => withMeter(scope, async () => {
        if (tel) writer.write(tel.part());
        let messages = modelMessages;
        // One line per turn for whoever improves the pack: what was asked, what the model did, what was refused, the verdicts.
        const turn: { instruction: string; answer?: string; calls: unknown[]; refusals: string[]; reviews: unknown[]; outcome?: string; saved?: string[]; language?: string; definitions?: string; clarify?: unknown; quickReply?: unknown; card?: AnswerCard } = {
          instruction: instruction.slice(0, 2000),
          calls: [],
          refusals: [],
          reviews: [],
          ...(picked ? { language: picked } : {}),
          definitions: defsVersion,
          ...(quickReply ? { quickReply } : {}),
        };
        // The findings that would make the held edits mislead; while there are any, they are dropped rather than saved.
        let misleading: Finding[] = [];
        let toldUnchanged = false;
        // A fix round put a misleading change right: the turn is saved as one version, so the wrong one never reaches the board.
        let corrected = false;
        // Round 1's tool calls with their results, and whether the turn ran to its end: what the answer store keeps.
        const results: { tool: string; input: unknown; output: unknown }[] = [];
        let completed = false;
        const say = (text: string) => {
          writeText(writer, `reply-${randomUUID()}`, text);
          turn.answer = text.slice(0, 2000);
        };
        // With a reviewer, round 1's words after its first edit wait for the verdict (heldReply).
        const held = reviewer ? heldReply(writer) : null;
        try {
          // Round 1 builds. Round 2 runs only to fix a misleading change, and its words are held
          // back until the fix has been checked, so a fix that failed never claims to have worked.
          // Round 1's words after an edit are held too, and dropped when round 2 replaces the edit:
          // the reply then says once what the board ended as.
          for (let round = 1; round <= 2; round++) {
            const fixing = round === 2;
            const builder = fixing ? escalate : builderModel;
            const role = fixing ? "escalate" : "build";
            // The asked-for effort goes with the chosen model; a different escalation model runs at its own default.
            const roundEffort = builder === builderModel ? effort : effortFor(builder);
            writer.write({ type: "data-round", data: { round, builder: builder.name, ...(roundEffort ? { effort: roundEffort } : {}) } });
            // Shaped per round: the escalation model may speak another API.
            const call = shapeCall(builder, { system, messages, tools: tools as ToolSet, loop: true, effort: roundEffort });
            // The stream is started and read inside the round's scope, so every step of its tool loop is attributed to it.
            const result = withMeter({ role, effort: roundEffort }, () => {
              const r = streamText({ model: builder.languageModel, ...call, stopWhen: [stepCountIs(12), stopOnRepeatedRefusals(3)], experimental_transform: replyGuard });
              // A rejected tool call shows its reason (a chart kind that does not exist, a missing title), not "An error occurred.".
              const ui = r.toUIMessageStream({ sendStart: round === 1, sendFinish: false, onError: (e) => (e instanceof Error ? e.message : String(e)).slice(0, 300) });
              writer.merge(fixing ? ui.pipeThrough(withoutText()) : held ? ui.pipeThrough(held.stream) : ui);
              return r;
            });
            const steps = await result.steps;
            let answer = (await result.text).trim();
            turn.calls.push(...steps.flatMap((s) => s.toolCalls.map((c) => ({ tool: c.toolName, input: (c as { input?: unknown }).input }))));
            if (!fixing) results.push(...steps.flatMap((s) => s.toolResults.map((r) => ({ tool: r.toolName, input: r.input, output: r.output }))));
            // A clarifying question: the readings go to the client as quick replies, and the turn's line says what was asked.
            if (!fixing) {
              const asked = clarifyOf(steps as never);
              if (asked) {
                turn.clarify = asked.record;
                if (asked.quickReplies) writer.write({ type: "data-clarify", data: asked.quickReplies });
              }
            }
            const refused = refusalsFrom(steps as never);
            turn.refusals.push(...refused);
            const history = [...messages, ...steps.flatMap((s) => s.response.messages)];
            const finish = await result.finishReason;
            tel?.round({ steps, finish, answered: !!answer, maxSteps: 12, fix: !!fixing });
            if (!answer) {
              // A tool loop stopped before the model said a word (the step cap, or the guard on
              // repeated refusals). The board may have changed on the way, so the reply describes
              // the board as it now is against the start of the turn, never just the last refusal.
              if (finish === "tool-calls") answer = await closingSummary(role, builder, roundEffort, history, refused);
              // The provider's own safety check declined the turn, or the model stopped on refusals
              // without editing: say so, rather than end it in silence.
              else if (finish === "content-filter") answer = `${builder.name} declined to answer this request.`;
              // Every try was refused or failed: one short line in the person's language. The refusals themselves
              // stay word for word in the turn's record (turn.refusals, the audit line); the model has read them.
              else if (refused.length)
                answer = failedTurnLine(failureKinds(steps as never), h.pack.pack, picked !== "auto" ? picked : null, latest, body.uiLanguage, language?.board, req.headers["accept-language"]);
              if (answer && !fixing) (held ? held.say(`reply-${randomUUID()}`, answer) : say(answer));
            }
            if (!fixing) turn.answer = answer.slice(0, 2000);
            if (!reviewer) break;
            // Questions get no review: there is nothing on the board to check. A turn is reviewed when
            // the board gained a version, or when the model tried an edit or its reply claims one.
            const gained = (await store.versions(boardId)).some((v) => v.version > startVersion);
            if (!fixing && !wantsReview(gained, steps as never)) break;
            // The same edits, on a board with the same content, as an edit the reviewer accepted before: it stands.
            if (!fixing && gained && (await opts.reuse?.acceptedBefore(reuseTurn, steps as never))) {
              turn.reviews.push({ round, skipped: "the same edits were accepted before on a board like this one" });
              break;
            }
            const verdict = await review(writer, reviewer, turn.refusals.slice(-8));
            const material = materialFindings(verdict);
            tel?.reviewed({ material: material.length, fix: !!fixing });
            // Round 1's held words go out when its edit stands; a fix round's words will replace them.
            if (!fixing) material.length ? held?.drop() : held?.release();
            writer.write({ type: "data-review", data: { round, reviewer: reviewer.name, ...verdict, raw: undefined } });
            turn.reviews.push({ round, satisfied: verdict.satisfied, unavailable: verdict.unavailable, findings: verdict.findings, note: verdict.note, ...(verdict.reading ? { reading: verdict.reading } : {}) });
            // An unstated or wrong reading the reviewer saw joins the open-questions log, for an admin to settle.
            if (verdict.reading && defs && verdict.reading.readings.length >= 2)
              void defs.note(h.name, { pattern: verdict.reading.question, readings: verdict.reading.readings.map((label) => ({ label, explanation: "" })), example: instruction, source: "reviewer" });
            if (!fixing && material.length) {
              // The change would mislead: one round to correct it, with the findings as the instruction.
              misleading = material;
              messages = [...history, { role: "user", content: fixPrompt(material) }];
              continue;
            }
            if (fixing && material.length) {
              // Still misleading after its one fix: nothing from this turn is saved, and the reply says so.
              misleading = material;
              const why = material.map((f) => `- ${f.problem}`).join("\n");
              say((await toolsOff(role, builder, roundEffort, history, `${ROLLBACK_PROMPT}\n${why}`)) || rolledBackLine(material));
              toldUnchanged = true;
              break;
            }
            if (fixing) {
              say(answer || `I corrected my earlier change. ${misleading.map((f) => f.forUser).join(" ")}`.trim());
              corrected = true;
            }
            misleading = [];
            // Minor findings: the change stands, and the reply says what to know in one plain sentence.
            const minor = verdict.userNote || verdict.findings.map((f) => f.forUser).filter(Boolean).join(" ");
            if (minor) writeText(writer, `note-${randomUUID()}`, minor);
            break;
          }
          completed = true;
        } catch (e) {
          tel?.failed(e);
          throw e;
        } finally {
          // A turn that ended before a verdict (no review, or a failure part-way) shows what round 1 said.
          held?.release();
          if (staged) {
            const saveLine = (outcome: "ok" | "refused", detail: string) => audit({ user, pack: h.name, board: boardId, action: "chat-save", outcome, detail });
            turn.saved = [];
            if (misleading.length) {
              const dropped = staged.discard();
              turn.outcome = "left unchanged";
              if (dropped.length) saveLine("refused", `nothing saved: ${dropped.length} draft ${dropped.length === 1 ? "edit" : "edits"} (${draftRange(dropped)}) dropped`);
              // The fix round failed part-way: the board is still as it was, and the reply should say so.
              if (!toldUnchanged) say(rolledBackLine(misleading));
            } else {
              try {
                const saved = await staged.commit({ asOne: corrected });
                turn.saved = saved.map((v) => `v${v.version}`);
                if (saved.length) {
                  turn.outcome = "saved";
                  saveLine("ok", `saved ${saved.map((v) => `v${v.version}: ${v.summary}`).join("; ")}`);
                }
              } catch (e) {
                const why = (e instanceof Error ? e.message : String(e)).slice(0, 200);
                turn.outcome = "not saved";
                saveLine("refused", `nothing saved: ${why}`);
                say(`The change could not be saved: ${why}`);
              }
            }
          }
          // To the person who asked, under their answer, and into the turn's audit line (bounded).
          const answered = card?.record();
          if (answered) {
            turn.card = answered;
            writer.write({ type: "data-answer-card", data: answered });
          }
          // Counted even when the turn failed part-way: the tokens were spent.
          const cost = turnCost(calls, queries);
          const summary = turnSummary(cost);
          tel?.ended({ cost, rolledBack: misleading.length > 0, saveFailed: turn.outcome === "not saved", refusals: turn.refusals });
          ledger.turn({ user, pack: h.name }, cost);
          audit({ user, pack: h.name, board: boardId, action: "chat-turn", outcome: "ok", detail: JSON.stringify({ builder: builderModel.name, ...(effort ? { effort } : {}), queueMs: place.queueMs, ...turn, ...summary, cost, ms: Date.now() - started }) });
          // After the save: what a Retry, or the client's check after a cut-off reply, finds.
          await endTurn(turn.answer, !completed, dataCalls);
          place.release();
          // A turn that asked a clarifying question is not kept: its reply is a question, and its buttons are not saved.
          void opts.reuse?.remember(reuseTurn, { completed: completed && !misleading.length && !(turn.clarify as { asked?: boolean } | undefined)?.asked, reply: turn.answer ?? "", calls: results, saved: turn.saved ?? [], reviewed: turn.reviews.length > 0, accepted: !misleading.length, fixed: corrected, costUsd: summary.costUsd });
          writer.write({ type: "data-usage", data: { ...cost, summary } });
        }
        writer.write({ type: "finish" });
      }).finally(() => place.release()),
      onError: (e) => (e instanceof Error ? e.message : String(e)),
    }));
    return respond(res, stream, tel);
  }

  async function respond(res: ServerResponse, stream: ReadableStream<UIMessageChunk>, tel?: TurnCapture | null) {
    // The reader going away before the answer finished is an answer left early (telemetry).
    res.on("close", () => res.writableEnded || tel?.left());
    const response = createUIMessageStreamResponse({ stream: tel ? tel.watch(stream) : stream });
    // Unbuffered all the way: a proxy that holds the stream while the
    // reviewer thinks would cut it as idle.
    const headers: Record<string, string> = { "x-accel-buffering": "no" };
    response.headers.forEach((v, k) => (headers[k] = v));
    // Already open when the turn waited in the queue: its place was sent first.
    if (!res.headersSent) {
      res.writeHead(response.status, headers);
      res.flushHeaders();
      res.socket?.setNoDelay(true);
    }
    try {
      if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
    } catch {
      // The reader went away mid-turn. The turn runs on, and its edits are saved, or not, as if they were still there.
    }
    res.end();
    // Written once the turn has ended, which it does even after a reader leaves.
    await tel?.record();
  }
}
