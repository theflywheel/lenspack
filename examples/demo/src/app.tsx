import * as React from "react";

import { BookOpen, ChevronDown, Copy, History, LayoutGrid, Lock, Plus, RotateCcw, Trash2, Undo2, Users, X } from "lucide-react";

import type { Board as BoardT, Catalogue } from "@lenspack/core";
import { Board, BoardProvider, DateRangeInputs, DrillPath, lazyAdapter, useBoard, useFilters, useVersions, versionByline, type BoardHost, type ExportFormat, type FilterOption, type RemovedWidget, type WidgetData } from "@lenspack/react";
import { download, queryExportPath, widgetExportPath } from "./download";

import { Button } from "./components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./components/ui/popover";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "./components/ui/select";
import { Separator } from "./components/ui/separator";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";

import type { ModelInfo } from "./chat";
import { assistantName, page } from "./page";
import { ProfileMenu } from "./profile";
import { type PackEntry, ShareButton, boardGroups, boardMenu, fromMenuValue, menuValue, packTitle, reachedBy } from "./sharing";
import { SplitView } from "./split";

// The board app, built from shadcn components. The board itself is rendered
// by @lenspack/react; everything around it — chat, ops, filters, history —
// is host UI, and the provider's hooks give it all it needs.

// What the first paint can do without comes in chunks of its own: the chat
// and the AI SDK, the metrics and usage pages, and recharts. recharts starts
// loading with this module, alongside the board request, and charts draw when
// it lands; KPIs and tables do not wait for it.
const ChatPanel = React.lazy(() => import("./chat").then((m) => ({ default: m.ChatPanel })));
const MetricsReference = React.lazy(() => import("./metrics").then((m) => ({ default: m.MetricsReference })));
const UsagePage = React.lazy(() => import("./usage").then((m) => ({ default: m.UsagePage })));
const recharts = import("@lenspack/react/adapters/recharts").then((m) => m.rechartsAdapter);
const charts = lazyAdapter("recharts", () => recharts);

/** The effort a turn asks for: the remembered one if this model takes it; "" leaves it to the server's default. */
const effortOf = (info: ModelInfo | undefined, remembered: string) => (info?.efforts?.levels.includes(remembered) ? remembered : "");

// Requests the page's HTML already started (see vite.config.ts), taken once.
type Boot = { index: Promise<any>; board: Promise<any> | null; path: string | null };
const boot = (window as unknown as { __lenspackBoot?: Boot }).__lenspackBoot;
const takeBoot = <K extends "index" | "board">(key: K, path?: string) => {
  if (!boot || !boot[key] || (key === "board" && boot.path !== path)) return null;
  const p = boot[key];
  boot[key] = null as never;
  return p;
};

const api = async (path: string, init?: RequestInit) => {
  const r = await fetch(`/api${path}`, { headers: { "content-type": "application/json" }, ...init });
  if (r.status === 401 && reloadToSignIn()) return new Promise<never>(() => {});
  return r.json().catch(() => ({ error: `${r.status} ${r.statusText}` }));
};

// Signed out behind a login proxy: loading the page again goes through its
// sign-in. At most once in 30 s, so a server that turns everyone away shows
// its error instead of reloading forever.
function reloadToSignIn() {
  try {
    if (Date.now() - Number(sessionStorage.getItem("lenspack-signin") ?? 0) < 30_000) return false;
    sessionStorage.setItem("lenspack-signin", String(Date.now()));
  } catch {
    return false;
  }
  location.reload();
  return true;
}

// @lenspack/react's filter bar and history, drawn with shadcn components: the
// hooks hold the behaviour, this file only the look.
function FilterBar() {
  const { filters, shown, active, select, clear } = useFilters();
  if (!shown) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2" data-testid="lp-filter-bar">
      <DrillPath />
      {filters.map((f) => (
        <div key={f.id} className="flex items-center gap-2 text-sm" title={f.narrows}>
          <span className="text-muted-foreground">{f.label}</span>
          {f.type === "daterange" ? (
            <DateRangeInputs filter={f} value={f.value} onChange={(v) => select(f.field, v)} className="h-7 rounded-md border border-input bg-transparent px-2 text-sm dark:bg-input/30" />
          ) : (
          <Select value={f.value || "__all__"} onValueChange={(v) => select(f.field, v === "__all__" ? "" : v)}>
            <SelectTrigger size="sm" className="min-w-32" data-testid={`filter-${f.field}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">All</SelectItem>
              {f.options.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.value} <span className="text-muted-foreground">({o.count.toLocaleString()})</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          )}
        </div>
      ))}
      {active && (
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={clear}>
          <X /> Clear
        </Button>
      )}
    </div>
  );
}

// Density and packing: the same set_layout_mode op the chat uses.
function LayoutMode() {
  const { board, apply } = useBoard();
  const mode = board.config.grid.fill ? "packed" : board.config.grid.density;
  return (
    <Select
      value={mode}
      onValueChange={(v) => void apply([{ op: "set_layout_mode", density: v === "comfortable" ? "comfortable" : "compact", fill: v === "packed" }])}
    >
      <SelectTrigger size="sm" aria-label="Layout density" data-testid="density-select">
        <LayoutGrid className="text-muted-foreground" />
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="comfortable">Comfortable</SelectItem>
        <SelectItem value="compact">Compact</SelectItem>
        <SelectItem value="packed">Packed</SelectItem>
      </SelectContent>
    </Select>
  );
}

// Version history in a popover. Clicking a version shows it; nothing changes until Restore.
function VersionHistory({ onReverted }: { onReverted: () => void }) {
  const { board, previewing, preview } = useBoard();
  const [open, setOpen] = React.useState(false);
  const { available, versions, latest, busy, restore } = useVersions(open);
  if (!available) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" data-testid="history-toggle">
          <History /> v{board.version}
          {previewing && <span className="text-muted-foreground">(viewing)</span>}
          <ChevronDown className="opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 p-0">
        {/* A plain scrolling box: the list must stay inside the popover. */}
        <div className="max-h-96 overflow-y-auto overscroll-contain p-2" data-testid="version-history">
          {versions.map((v) => {
            const shown = v.version === board.version;
            const isLatest = v.version === latest;
            return (
              <button
                type="button"
                key={v.version}
                data-testid={`version-${v.version}`}
                aria-current={shown ? "true" : undefined}
                onClick={() => preview(isLatest ? null : v)}
                className={`flex w-full items-start gap-2 rounded-md px-2 py-2 text-left hover:bg-accent ${shown ? "bg-accent" : ""}`}
              >
                <div className="min-w-0 flex-1 text-sm">
                  <p>
                    <span className="font-mono text-xs">v{v.version}</span> {v.summary || "no change recorded"}
                    {isLatest && <span className="ml-1 text-xs text-muted-foreground">(current)</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">{versionByline(v)}</p>
                </div>
                {!isLatest && restore && (
                  <span
                    role="button"
                    tabIndex={0}
                    className="inline-flex h-7 items-center gap-1 rounded px-2 text-xs hover:bg-background"
                    data-testid={`restore-${v.version}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void restore(v.version).then(() => (setOpen(false), onReverted()));
                    }}
                  >
                    <RotateCcw className="size-3" /> {busy === v.version ? "…" : "restore"}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** While an older version is shown: say so, and offer the two ways out. */
function PreviewBanner({ onReverted }: { onReverted: () => void }) {
  const { previewing, preview } = useBoard();
  const { busy, restore } = useVersions(false);
  if (!previewing) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed px-3 py-2 text-sm" data-testid="preview-banner">
      <span>
        Viewing <span className="font-mono">v{previewing.version}</span> — read-only. {previewing.summary}
      </span>
      <span className="flex-1" />
      <Button variant="ghost" size="sm" onClick={() => preview(null)}>
        Back to current
      </Button>
      {restore && (
        <Button size="sm" disabled={busy !== null} data-testid="preview-restore" onClick={() => void restore(previewing.version).then(onReverted)}>
          <RotateCcw /> Restore this version
        </Button>
      )}
    </div>
  );
}

const VIEWS = ["board", "metrics", "usage"] as const;
type View = (typeof VIEWS)[number];
const isView = (v: string | null): v is View => (VIEWS as readonly string[]).includes(v ?? "");

type Catalog = (PackEntry & { description?: string })[];
/** Who the server says is signed in; absent on an open server. */
type Me = { user: string; edit: boolean; maintain: boolean; usage?: boolean; signOut?: string };
/** Downloads, when the server lets this caller export: the formats and where a file stops. */
type Exporting = { formats: ExportFormat[]; maxRows: number } | null;

// "Removed … · Undo": no confirmation before a removal, because every change is
// a version; this is the quick way back. It goes by itself after a while.
function UndoToast({ title, onUndo, onClose }: { title: string; onUndo?: () => void; onClose: () => void }) {
  React.useEffect(() => {
    const t = setTimeout(onClose, 10_000);
    return () => clearTimeout(t);
  }, [onClose]);
  return (
    <div role="status" aria-live="polite" className="fixed bottom-4 left-1/2 z-50 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-1 rounded-md border bg-popover py-1 pr-1 pl-3 text-sm text-popover-foreground shadow-lg" data-testid="undo-toast">
      <span className="truncate">
        Removed <span className="font-medium">“{title}”</span>
      </span>
      {onUndo && (
        <>
          <span className="px-1 text-muted-foreground" aria-hidden="true">·</span>
          <Button variant="ghost" size="sm" className="h-7 px-2" onClick={onUndo} data-testid="undo-remove">
            <Undo2 /> Undo
          </Button>
        </>
      )}
      <Button variant="ghost" size="icon" className="size-7 text-muted-foreground" onClick={onClose} aria-label="Dismiss">
        <X />
      </Button>
    </div>
  );
}

export function App() {
  const params = new URLSearchParams(location.search);
  const [catalog, setCatalog] = React.useState<Catalog>([]);
  const [chatEnabled, setChatEnabled] = React.useState(false);
  const [models, setModels] = React.useState<ModelInfo[]>([]);
  const [model, setModel] = React.useState<string>(params.get("model") ?? "");
  // Remembered like the model; sent only to a model that takes it.
  const [effortWanted, setEffort] = React.useState<string>(params.get("effort") ?? "");
  const effort = effortOf(models.find((m) => m.name === model), effortWanted);
  // A URL naming nothing opens the deployment's home board, if it has one.
  const [home] = React.useState(() => (params.get("example") || params.get("board") || !page.home ? null : page.home.split("/")));
  const [example, setExample] = React.useState<string>(params.get("example") ?? home?.[0] ?? "");
  const [boardId, setBoardId] = React.useState<string>(params.get("board") ?? home?.[1] ?? "");
  const [state, setState] = React.useState<{ board: BoardT; catalogue: Catalogue; writable: boolean } | null>(null);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [me, setMe] = React.useState<Me | null>(null);
  const [exporting, setExporting] = React.useState<Exporting>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  // Edits made by hand (a drag, an ×, a rollback): the chat says
  // what it will be told once they settle. Chat's own edits do not count.
  const [edits, setEdits] = React.useState(0);
  const noteEdit = React.useCallback(() => setEdits((n) => n + 1), []);
  // The widget just removed by its ×, until undone or dismissed.
  const [removed, setRemoved] = React.useState<(RemovedWidget & { key: number }) | null>(null);
  const dismissRemoved = React.useCallback(() => setRemoved(null), []);
  // The board, or in its place the pack's metrics reference or what the AI has cost.
  const [view, setView] = React.useState<View>(isView(params.get("view")) ? (params.get("view") as View) : "board");
  const loadIndex = React.useCallback(async () => {
    const r = await api("/");
    setCatalog(r.examples);
    return r.examples as Catalog;
  }, []);

  React.useEffect(() => {
    // The page's own early request cannot follow a sign-in; on any failure, ask again.
    const index = Promise.resolve(takeBoot("index") ?? api("/")).catch(() => api("/"));
    void index.then((r) => {
      // Signed out, or not let in: say so rather than wait.
      if (!r.examples) return setProblem(r.error ?? "The board API did not answer");
      setCatalog(r.examples);
      setMe(r.me ?? null);
      setExporting(r.export ?? null);
      setChatEnabled(!!r.chat);
      const ms: ModelInfo[] = r.models ?? [];
      setModels(ms);
      // First available provider is the default; a URL choice wins if it exists.
      if (!ms.some((m) => m.name === model)) setModel(ms.find((m) => m.available !== false)?.name ?? ms[0]?.name ?? "");
      // A URL naming only a board opens it in the pack that has it. One naming
      // an example this server has not seeded falls back to the first one it
      // has, rather than loading forever.
      const examples: Catalog = r.examples;
      const known = examples.find((e) => e.example === example) ?? examples.find((e) => !example && e.boards.some((b) => b.id === boardId)) ?? examples[0];
      if (!known) return setProblem("No examples are seeded on this server. Run: pnpm seed commerce ./commerce.duckdb");
      if (known.example !== example) setExample(known.example);
      if (!known.boards.some((b) => b.id === boardId)) setBoardId(boardGroups(known.boards, r.me ?? null).flatMap((g) => g.boards)[0]?.id ?? "");
    });
  }, []);

  const base = `/${example}/${boardId}`;
  // The first paint needs the board, its data and its filter options: one
  // request brings all three, and the host serves them from this primer.
  const primer = React.useRef<{ config: string; data: Record<string, WidgetData>; options: Record<string, FilterOption[]> } | null>(null);
  // The board's filter selections as last loaded: the chat sends them with each question.
  const picked = React.useRef<Record<string, string>>({});
  const reloadBoard = React.useCallback(
    (withData = false) => {
      const fetchBoard = () => api(`${base}${withData ? "?include=data,options" : ""}`);
      const first = Promise.resolve((withData && takeBoot("board", base)) || fetchBoard()).catch(fetchBoard);
      void first.then((r) => {
        if (!r.board) return setProblem(r.error ?? "This board does not exist");
        setProblem(null);
        if (withData && r.data) primer.current = { config: JSON.stringify(r.board.config), data: r.data, options: r.options ?? {} };
        // A server from before owners says nothing: everything is writable there.
        setState({ board: { ...r.board, updatedAt: new Date(r.board.updatedAt) }, catalogue: r.catalogue, writable: r.writable !== false });
      });
    },
    [base],
  );
  // The board loads when the board changes, and only then: the model is a
  // view choice, not a reason to fetch it again.
  React.useEffect(() => {
    if (!example || !boardId) return;
    reloadBoard(true);
  }, [example, boardId, reloadBoard]);
  React.useEffect(() => {
    if (!example || !boardId) return;
    history.replaceState(null, "", `${location.pathname}?example=${example}&board=${boardId}${model ? `&model=${encodeURIComponent(model)}` : ""}${effortWanted ? `&effort=${encodeURIComponent(effortWanted)}` : ""}${view !== "board" ? `&view=${view}` : ""}`);
  }, [example, boardId, model, effortWanted, view]);
  React.useEffect(() => {
    if (state) document.title = `${state.board.config.title} · ${page.title ?? assistantName()}`;
  }, [state]);

  const writable = state?.writable ?? false;
  const host = React.useMemo<BoardHost>(
    () => ({
      loadBoardData: (config, selections) => {
        picked.current = selections;
        const p = primer.current;
        if (p && Object.keys(selections).length === 0 && JSON.stringify(config) === p.config) {
          // Used once: a refresh or a new selection asks the server.
          primer.current = { ...p, config: "" };
          return Promise.resolve(p.data);
        }
        return api(`${base}/data?${new URLSearchParams(Object.fromEntries(Object.entries(selections).map(([k, v]) => [`f_${k}`, v])))}`);
      },
      applyOps: async (ops) => {
        const r = await api(`${base}/ops`, { method: "POST", body: JSON.stringify({ ops }) });
        if (r.ok) r.board.updatedAt = new Date(r.board.updatedAt);
        return r;
      },
      saveLayout: async (layout, summary) => {
        const b = await api(`${base}/layout`, { method: "POST", body: JSON.stringify({ layout, summary }) });
        return { ...b, updatedAt: new Date(b.updatedAt) };
      },
      loadWidgetPage: (id, page, selections) =>
        api(`${base}/page?${new URLSearchParams({ widget: id, page: String(page), ...Object.fromEntries(Object.entries(selections).map(([k, v]) => [`f_${k}`, v])) })}`),
      loadFilterOptions: (field) => {
        const hit = primer.current?.options[field];
        return hit ? Promise.resolve(hit) : api(`${base}/options?field=${encodeURIComponent(field)}`);
      },
      ...(exporting
        ? { exports: { formats: exporting.formats, maxRows: exporting.maxRows, download: (id: string, format: ExportFormat, selections: Record<string, string>) => download(widgetExportPath(base, id, format, selections)) } }
        : {}),
      loadVersions: async () => (await api(`${base}/versions`)).map((v: { createdAt: string }) => ({ ...v, createdAt: new Date(v.createdAt) })),
      // Read-only boards show their history without the restore buttons.
      ...(writable
        ? {
            revertTo: async (version: number) => {
              const b = await api(`${base}/revert`, { method: "POST", body: JSON.stringify({ version }) });
              return b?.config ? { ...b, updatedAt: new Date(b.updatedAt) } : null;
            },
          }
        : {}),
    }),
    [base, writable, exporting],
  );

  // Making, copying, sharing and deleting boards: what owners need.
  const canMake = me ? me.edit : true;
  // Usage names everyone, so the server shows it to maintainers; on an open server that is everyone.
  const canSeeUsage = me ? (me.usage ?? me.maintain) : true;
  const entry = catalog.find((c) => c.example === example)?.boards.find((b) => b.id === boardId);
  const open = async (r: { id?: string; error?: string }) => {
    if (!r.id) return setNotice(r.error ?? "That did not work");
    setNotice(null);
    await loadIndex();
    setBoardId(r.id);
  };
  const newBoard = async () => {
    const title = window.prompt("Name the new board", "Untitled board");
    if (title) await open(await api(`/${example}/boards`, { method: "POST", body: JSON.stringify({ title }) }));
  };
  const copyBoard = async () => open(await api(`${base}/copy`, { method: "POST", body: "{}" }));
  const deleteBoard = async () => {
    if (!window.confirm(`Delete “${state?.board.config.title}”? Its history goes with it.`)) return;
    const r = await api(base, { method: "DELETE" });
    if (r.error) return setNotice(r.error);
    const next = await loadIndex();
    setBoardId(next.find((c) => c.example === example)?.boards.find((b) => !b.owner)?.id ?? "");
  };

  const current = catalog.find((c) => c.example === example);
  // The deployment's own line under the title, if it has one.
  const intro = page.intro;
  // The questions asked most on this board, from the server's saved answers: shown first, one click answers from them.
  const [asked, setAsked] = React.useState<string[]>([]);
  React.useEffect(() => {
    setAsked([]);
    if (!boardId) return;
    let live = true;
    void api(`${base}/suggestions`)
      .then((r: { suggestions?: string[] }) => live && setAsked(Array.isArray(r.suggestions) ? r.suggestions.slice(0, 4) : []))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [base, boardId]);
  const suggestions = React.useMemo(() => {
    if (!state) return asked;
    const m = state.catalogue.measures;
    const d = state.catalogue.dimensions.filter((x) => x.type !== "time");
    const timed = m.find((x) => state.catalogue.entities.find((e) => e.key === x.entity)?.hasTime) ?? m[0];
    const ideas = [
      `Add a KPI for ${m[0]?.label.toLowerCase()} across the top`,
      d[0] && m[1] ? `Show ${m[1].label.toLowerCase()} by ${d[0].label.toLowerCase()} as a bar chart` : "",
      timed ? `Plot ${timed.label.toLowerCase()} per week for the last 12 weeks` : "",
      "Make the first chart full width",
    ].filter((q) => q && !asked.includes(q));
    return [...asked, ...ideas].slice(0, 6);
  }, [state, asked]);

  const undoRemove = async () => {
    if (!removed || !host.revertTo) return;
    setRemoved(null);
    await host.revertTo(removed.restore);
    noteEdit();
    reloadBoard();
  };

  if (problem) return <div className="mx-auto max-w-6xl p-6 text-sm text-destructive">{problem}</div>;
  if (!state) return <div className="mx-auto max-w-6xl p-6 text-sm text-muted-foreground">Loading…</div>;

  // Board only, for screenshots and embeds.
  if (params.get("chrome") === "0")
    return (
      <div className="min-h-screen bg-background p-4 text-foreground font-sans antialiased">
        <BoardProvider key={`${base}:${state.board.version}`} board={state.board} catalogue={state.catalogue} host={host} editable={false} charts={charts}>
          <h1 className="mb-3 text-lg font-semibold tracking-tight">{state.board.config.title}</h1>
          <Board />
        </BoardProvider>
      </div>
    );

  return (
    <div className="min-h-screen bg-background text-foreground font-sans antialiased">
      <header className="sticky top-0 z-30 border-b border-rule bg-background/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-[2400px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 lg:px-5">
          <div className="flex shrink-0 items-center gap-2">
            <a href="/" className="font-mono text-base font-semibold tracking-tight text-foreground">
              {page.title ?? assistantName()}
            </a>
          </div>
          {/* One menu for every board; the board's pack comes with it. */}
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <Select
              value={menuValue(example, boardId)}
              onValueChange={(v) => {
                const next = fromMenuValue(v);
                setExample(next.example);
                setBoardId(next.board);
                setView("board");
              }}
            >
              <SelectTrigger size="sm" className="max-w-full min-w-0 text-xs sm:max-w-96" aria-label="Board" data-testid="board-select">
                {/* Which pack, only when there is more than one to tell apart; on a phone the board title needs the room. */}
                {catalog.length > 1 ? (
                  <span className="hidden max-w-32 shrink-0 truncate text-muted-foreground sm:inline" data-testid="board-select-pack">
                    {packTitle(current)}
                  </span>
                ) : (
                  <span className="shrink-0 text-muted-foreground">Board</span>
                )}
                <SelectValue>{entry?.title ?? state.board.config.title}</SelectValue>
              </SelectTrigger>
              <SelectContent position="popper" align="start" className="max-w-[calc(100vw-2rem)] min-w-64">
                {/* Each group under its own heading, apart from the next; empty ones are left out. */}
                {boardMenu(catalog, me)
                  .filter((g) => g.items.length > 0)
                  .map((g, i) => (
                    <React.Fragment key={g.key}>
                      {i > 0 && <SelectSeparator className="my-1.5" />}
                      <SelectGroup data-testid={`board-group-${g.key}`}>
                        <SelectLabel className="flex items-center gap-1.5 pt-2 pb-1 text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
                          <g.icon className="size-3.5 shrink-0" /> <span className="truncate">{g.label}</span>
                          <span className="ml-auto pl-3 font-mono font-normal tabular-nums">{g.items.length}</span>
                        </SelectLabel>
                        {g.items.map(({ example: ex, pack, board: b }) => (
                          <SelectItem key={menuValue(ex, b.id)} value={menuValue(ex, b.id)} textValue={b.title}>
                            {b.title}
                            {g.key === "shared" && (
                              <span className="text-muted-foreground" title={reachedBy(b)}>
                                {" "}
                                · {b.owner}, {b.everyone ? "with everyone" : "with you"}
                              </span>
                            )}
                            {g.key === "yours" && b.shared && <Users className="size-3.5" aria-label="shared" />}
                            {!g.key.startsWith("pack") && catalog.length > 1 && <span className="text-muted-foreground"> · {pack}</span>}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </React.Fragment>
                  ))}
              </SelectContent>
            </Select>
            <Button variant={view === "metrics" ? "secondary" : "ghost"} size="sm" className="text-xs" onClick={() => setView(view === "metrics" ? "board" : "metrics")} aria-pressed={view === "metrics"} data-testid="metrics-view">
              <BookOpen /> Metrics
            </Button>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {canMake && (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button variant="outline" size="icon" className="size-8 rounded-full" onClick={newBoard} aria-label="New board" data-testid="new-board">
                      <Plus />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">New board</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            )}
            <ProfileMenu user={me?.user} signOut={me?.signOut} onUsage={canSeeUsage ? () => setView("usage") : undefined} />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[2400px] px-4 py-6 lg:px-5">
        {view !== "board" ? (
          <React.Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
            {view === "metrics" ? <MetricsReference example={example} title={catalog.length > 1 ? packTitle(current) : undefined} load={api} onClose={() => setView("board")} /> : <UsagePage load={api} onClose={() => setView("board")} />}
          </React.Suspense>
        ) : (
        <SplitView
          enabled={chatEnabled}
          main={
            <BoardProvider key={`${base}:${state.board.version}:${writable}`} board={state.board} catalogue={state.catalogue} host={host} charts={charts} editable={writable} onEdit={noteEdit}>
              <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h1 className="font-mono text-lg font-semibold tracking-[-0.02em] text-foreground">{state.board.config.title}</h1>
                  {intro && <p className="mt-1 max-w-[70ch] text-sm text-muted-foreground" data-testid="intro">{intro}</p>}
                  {!writable && (
                    <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground" data-testid="read-only">
                      <Lock className="size-3" /> {state.board.owner ? `${state.board.owner}'s board. ${reachedBy(state.board)}.` : "The pack's own board."} Read-only{canMake ? ": save a copy to change it." : "."}
                    </p>
                  )}
                  {notice && <p className="mt-1 text-xs text-destructive">{notice}</p>}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canMake && (
                    <Button variant={writable ? "ghost" : "default"} size="sm" onClick={copyBoard} data-testid="copy-board">
                      <Copy /> Save a copy
                    </Button>
                  )}
                  {writable && state.board.owner && (
                    <>
                      <ShareButton base={base} title={state.board.config.title} owner={state.board.owner} entry={entry} load={api} onSaved={() => void loadIndex()} />
                      <Button variant="ghost" size="sm" onClick={deleteBoard} data-testid="delete-board" aria-label="Delete board">
                        <Trash2 />
                      </Button>
                    </>
                  )}
                  {writable && <LayoutMode />}
                  <VersionHistory onReverted={reloadBoard} />
                </div>
              </div>
              <div className="space-y-3">
                <PreviewBanner onReverted={reloadBoard} />
                <FilterBar />
              </div>
              <Separator className="my-4" />
              <Board onWidgetRemoved={(r) => setRemoved({ ...r, key: Date.now() })} />
            </BoardProvider>
          }
          side={(hide) =>
            writable ? (
              <React.Suspense fallback={<div className="rounded-md border p-4 text-sm text-muted-foreground">Loading chat…</div>}>
                <ChatPanel
                  key={`${base}:${model}:${effort}`}
                  base={base}
                  suggestions={suggestions}
                  onTurnEnd={() => reloadBoard()}
                  boardVersion={state.board.version}
                  edits={edits}
                  onHide={hide}
                  models={models}
                  model={model}
                  onModelChange={setModel}
                  effort={effort}
                  onEffortChange={setEffort}
                  selections={() => picked.current}
                  exports={exporting ? { formats: exporting.formats, download: (call, format) => download(queryExportPath(base, call, format)) } : undefined}
                />
              </React.Suspense>
            ) : (
              <div className="sticky top-[4.5rem] rounded-md border p-4 text-sm text-muted-foreground" data-testid="chat-read-only">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="font-mono text-xs">build with chat</span>
                  <Button variant="ghost" size="sm" className="-my-1 -mr-2 h-7 px-2 text-xs" onClick={hide} aria-label="Hide chat" data-testid="chat-hide">
                    Hide
                  </Button>
                </div>
                Chat changes the board it sits beside, and this one is read-only.
                {canMake && (
                  <Button size="sm" className="mt-3 w-full" onClick={copyBoard}>
                    <Copy /> Save a copy to change it with chat
                  </Button>
                )}
              </div>
            )
          }
        />
        )}
      </main>
      {removed && <UndoToast key={removed.key} title={removed.title} onUndo={host.revertTo ? undoRemove : undefined} onClose={dismissRemoved} />}
    </div>
  );
}
