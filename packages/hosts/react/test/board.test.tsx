import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as React from "react";
import { describe, expect, it, vi } from "vitest";

import { type Board as BoardT, type BoardConfig, applyOps, emptyBoard, memoryStore, type Catalogue } from "@lenspack/core";

import "./setup";
import { formatDelta, formatValue } from "../src/format";
import { Board } from "../src/grid";
import { FilterBar } from "../src/filter-bar";
import { BoardProvider, useBoard, useBoardOps } from "../src/provider";
import type { BoardHost, WidgetData } from "../src/types";
import { VersionHistory } from "../src/versions";

const catalogue: Catalogue = {
  pack: "fx",
  version: 1,
  entities: [{ key: "items", hasTime: true, hasTenant: false }],
  dimensions: [{ key: "region", label: "Region", entity: "items", type: "string", verified: true }],
  measures: [
    { key: "count", label: "Count", entity: "items", format: "number", verified: true },
    { key: "rate", label: "Rate", entity: "items", format: "percent", verified: true },
  ],
};

function config(): BoardConfig {
  const r = applyOps(
    emptyBoard({ pack: "fx", version: 1 }, "Fixture board"),
    [
      { op: "add_widget", id: "k", widget: { kind: "kpi", title: "Total", query: { kind: "value", measure: "count", compare: "previous_period", time: { last: "7d" } } }, placement: { place: "top", width: "third" } },
      { op: "add_widget", id: "c", widget: { kind: "chart", chart: "bar", title: "By region", query: { kind: "breakdown", dimension: "region", measure: "count", limit: 5, sort: "desc" }, options: { legend: true, colorScheme: "default" } } },
      { op: "add_widget", id: "t", widget: { kind: "table", title: "Rates", query: { kind: "breakdown", dimension: "region", measure: "rate", limit: 5, sort: "desc" }, pageSize: 10 } },
      { op: "add_widget", id: "n", widget: { kind: "text", title: "Note", body: "<b>not markup</b>" } },
      { op: "add_filter", filter: { id: "f", type: "select", label: "Region", field: "region", applies: ["*"] } },
    ],
    catalogue,
  );
  if (!r.ok) throw new Error(r.error);
  return r.config;
}

const data: Record<string, WidgetData> = {
  k: { rows: [{ group: "count", value: 1234, count: 1234 }], total: 1234, format: "number", compare: { previous: 1000, delta: 0.234 } },
  c: { rows: [{ group: "north", value: 3, count: 3 }, { group: "south", value: 2, count: 2 }], total: 5, format: "number" },
  t: { rows: [{ group: "north", value: 0.25, count: 4 }], total: 4, format: "percent" },
};

function host(over: Partial<BoardHost> = {}): BoardHost {
  return {
    loadBoardData: vi.fn(async () => data),
    loadFilterOptions: vi.fn(async () => [{ value: "north", count: 3 }, { value: "south", count: 2 }]),
    ...over,
  };
}

const board = (c = config()): BoardT => ({ id: "b", pack: "fx", config: c, version: 1, updatedAt: new Date() });

describe("<Board>", () => {
  it("renders every widget from the config and formats values", async () => {
    render(
      <BoardProvider board={board()} catalogue={catalogue} host={host()}>
        <Board />
      </BoardProvider>,
    );
    expect(screen.getByTestId("lp-board").dataset.widgets).toBe("4");
    expect(screen.getByText("By region")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("kpi-value").textContent).toBe("1,234"));
    expect(screen.getByText("+23.4% vs previous")).toBeTruthy();
    expect(screen.getByText("25%")).toBeTruthy();
    // Text bodies are text nodes, never markup.
    expect(screen.getByText("<b>not markup</b>").querySelector("b")).toBeNull();
  });

  it("shows an inline error for one widget without taking the board down", async () => {
    const h = host({ loadBoardData: async () => ({ ...data, c: { rows: [], total: 0, format: "number", error: "boom", hint: "region" } }) });
    render(
      <BoardProvider board={board()} catalogue={catalogue} host={h}>
        <Board />
      </BoardProvider>,
    );
    await waitFor(() => expect(screen.getByText(/boom/)).toBeTruthy());
    expect(screen.getByTestId("kpi-value").textContent).toBe("1,234");
  });

  it("says plainly what a widget needs, with the host's link, when its data can't be had right now", async () => {
    const notice = { text: "Needs the device field, which is switched off.", action: { label: "Show the field", href: "#fields/device" } };
    const h = host({ loadBoardData: async () => ({ ...data, c: { rows: [], total: 0, format: "number", error: "unavailable", notice }, k: { rows: [], total: 0, format: "number", notice: { text: "Needs the person field." } } }) });
    render(
      <BoardProvider board={board()} catalogue={catalogue} host={h}>
        <Board />
      </BoardProvider>,
    );
    await waitFor(() => expect(screen.getByText(notice.text).className).toBe("lp-notice-text"));
    expect(screen.getByRole("link", { name: "Show the field" }).getAttribute("href")).toBe("#fields/device");
    // The notice takes the place of the error and of the figure; the other widgets still draw.
    expect(screen.queryByText("unavailable")).toBeNull();
    expect(screen.getByText("Needs the person field.")).toBeTruthy();
    expect(screen.queryByTestId("kpi-value")).toBeNull();
    expect(screen.getByText("25%")).toBeTruthy();
  });

  it("says beside the title when the source cut the answer", async () => {
    const note = "only the latest 20,000 hours are shown; the source has more than 20,000 rows for this series";
    const h = host({ loadBoardData: async () => ({ ...data, c: { ...data.c!, truncated: true, notes: [note] } }) });
    render(
      <BoardProvider board={board()} catalogue={catalogue} host={h}>
        <Board />
      </BoardProvider>,
    );
    await waitFor(() => expect(screen.getByText(note).className).toBe("lp-widget-note"));
  });

  it("lets any UI drive edits through useBoardOps", async () => {
    const store = memoryStore();
    await store.create({ id: "b", pack: { pack: "fx", version: 1 }, config: config(), title: "x" });
    const h = host({ applyOps: (ops) => store.patch({ id: "b", ops, catalogue }) });
    function Rename() {
      const { apply, version } = useBoardOps();
      return (
        <button onClick={() => void apply([{ op: "set_title", title: "Renamed" }])} data-testid="rename">
          v{version}
        </button>
      );
    }
    render(
      <BoardProvider board={await store.get("b").then((b) => b!)} catalogue={catalogue} host={h}>
        <Rename />
        <Board />
      </BoardProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("rename"));
    });
    await waitFor(() => expect(screen.getByTestId("rename").textContent).toBe("v2"));
    expect((await store.get("b"))?.config.title).toBe("Renamed");
  });
});

describe("removing a widget by hand", () => {
  it("offers an × per widget on a writable board, removes through ops, and hands the host the version to undo to", async () => {
    const store = memoryStore();
    await store.create({ id: "b", pack: { pack: "fx", version: 1 }, config: config(), title: "x" });
    const applyOps = vi.fn((ops: Parameters<NonNullable<BoardHost["applyOps"]>>[0]) => store.patch({ id: "b", ops, catalogue }));
    const onRemoved = vi.fn();
    const onEdit = vi.fn();
    render(
      <BoardProvider board={(await store.get("b"))!} catalogue={catalogue} host={host({ applyOps, saveLayout: async () => (await store.get("b"))! })} onEdit={onEdit}>
        <Board onWidgetRemoved={onRemoved} />
      </BoardProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove By region" }));
    });
    expect(applyOps).toHaveBeenCalledWith([{ op: "remove_widget", id: "c" }]);
    await waitFor(() => expect(onRemoved).toHaveBeenCalledWith({ id: "c", title: "By region", restore: 1 }));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ version: 2 }));
    expect(screen.queryByText("By region")).toBeNull();
    expect(screen.getByTestId("lp-board").dataset.editable).toBe("true");
  });

  it("shows neither × nor handles on a read-only board", () => {
    const store = memoryStore();
    render(
      <BoardProvider board={board()} catalogue={catalogue} host={host({ applyOps: (ops) => store.patch({ id: "b", ops, catalogue }) })} editable={false}>
        <Board />
      </BoardProvider>,
    );
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
    expect(screen.getByTestId("lp-board").dataset.editable).toBeUndefined();
    // The grid keeps its resize handles in the page, marked hidden.
    expect(document.querySelectorAll(".react-grid-item:not(.react-resizable-hide) > .react-resizable-handle")).toHaveLength(0);
  });
});

describe("downloading a widget's data", () => {
  it("offers a download on each data widget only when the host can export, with the board's selections", async () => {
    const download = vi.fn(async () => undefined);
    const { unmount } = render(
      <BoardProvider board={board()} catalogue={catalogue} host={host()}>
        <Board />
      </BoardProvider>,
    );
    expect(screen.queryByTestId("export-t")).toBeNull();
    unmount();
    render(
      <BoardProvider board={board()} catalogue={catalogue} host={host({ exports: { formats: ["csv", "xlsx"], maxRows: 1000, download } })} initialSelections={{ region: "north" }}>
        <Board />
      </BoardProvider>,
    );
    // Every widget with data; a text widget has none.
    expect(["k", "c", "t"].every((id) => screen.queryByTestId(`export-${id}`))).toBe(true);
    expect(screen.queryByTestId("export-n")).toBeNull();
    fireEvent.click(screen.getByTestId("export-t"));
    expect(screen.getByText(/Up to 1,000 rows/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("export-t-xlsx"));
    await waitFor(() => expect(download).toHaveBeenCalledWith("t", "xlsx", { region: "north" }));
  });
});

describe("a compared breakdown table", () => {
  it("shows previous, change and share after the measure, and the Other row past the page", async () => {
    const r = applyOps(
      emptyBoard({ pack: "fx", version: 1 }, "Compared"),
      [{ op: "add_widget", id: "t", widget: { kind: "table", title: "Vs last month", query: { kind: "breakdown", dimension: "region", measure: "count", limit: 5, sort: "desc", compare: "previous_period", share: true, other: true, time: { last: "30d" } }, pageSize: 5 } }],
      catalogue,
    );
    if (!r.ok) throw new Error(r.error);
    const rows = [
      ...["a", "b", "c", "d", "e"].map((group) => ({ group, value: 0, count: 0 })),
      { group: "north", value: 6, count: 6, compare: { previous: 4, delta: 0.5 }, share: 0.6 },
      { group: "(other)", value: 4, count: 4, compare: { previous: 5, delta: -0.2 }, share: 0.4, other: true as const },
    ];
    render(
      <BoardProvider board={board(r.config)} catalogue={catalogue} host={host({ loadBoardData: async () => ({ t: { rows, total: 10, format: "number" } }) })}>
        <Board />
      </BoardProvider>,
    );
    await waitFor(() => expect(screen.getByText("(other)")).toBeTruthy());
    expect(Array.from(document.querySelectorAll(".lp-table th"), (th) => th.textContent)).toEqual(["", "Count", "Previous", "Change", "Share", ""]);
    expect(screen.getByText("+50%")).toBeTruthy();
    expect(screen.getByText("-20%")).toBeTruthy();
    expect(screen.getByText("60%")).toBeTruthy();
  });
});

describe("<FilterBar>", () => {
  it("loads options and reloads data with the selection", async () => {
    const h = host();
    const onChange = vi.fn();
    render(
      <BoardProvider board={board()} catalogue={catalogue} host={h} onSelectionsChange={onChange}>
        <FilterBar />
        <Board />
      </BoardProvider>,
    );
    await waitFor(() => expect(screen.getByText("north (3)")).toBeTruthy());
    expect(screen.getByTitle("Narrows everything")).toBeTruthy();
    fireEvent.change(screen.getByTestId("filter-region"), { target: { value: "north" } });
    expect(onChange).toHaveBeenCalledWith({ region: "north" });
    await waitFor(() => expect(h.loadBoardData).toHaveBeenLastCalledWith(expect.anything(), { region: "north" }));
    fireEvent.click(screen.getByText("Clear"));
    await waitFor(() => expect(h.loadBoardData).toHaveBeenLastCalledWith(expect.anything(), {}));
  });
});

describe("<FilterBar> date ranges", () => {
  it("picks dates from inputs, not from a column's values, and sets a range once both ends are in", async () => {
    const withDates = { ...catalogue, dimensions: [...catalogue.dimensions, { key: "renewed", label: "Renewed", entity: "items", type: "time" as const, verified: true }] };
    const r = applyOps(
      config(),
      [
        { op: "add_filter", filter: { id: "d", type: "daterange", label: "Dates", field: "time", applies: ["*"] } },
        { op: "add_filter", filter: { id: "n", type: "daterange", label: "Not renewed through", field: "renewed", match: "after", applies: ["*"] } },
      ],
      withDates,
    );
    if (!r.ok) throw new Error(r.error);
    const h = host();
    const onChange = vi.fn();
    render(
      <BoardProvider board={board(r.config)} catalogue={withDates} host={h} onSelectionsChange={onChange}>
        <FilterBar />
      </BoardProvider>,
    );
    await waitFor(() => expect(h.loadFilterOptions).toHaveBeenCalledWith("region"));
    expect(h.loadFilterOptions).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByTestId("filter-time-from"), { target: { value: "2026-01-01" } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId("filter-time-to"), { target: { value: "2026-01-31" } });
    expect(onChange).toHaveBeenLastCalledWith({ time: "2026-01-01..2026-01-31" });
    fireEvent.change(screen.getByTestId("filter-renewed"), { target: { value: "2026-02-28" } });
    expect(onChange).toHaveBeenLastCalledWith({ time: "2026-01-01..2026-01-31", renewed: "2026-02-28..2026-02-28" });
  });
});

describe("<VersionHistory>", () => {
  it("lists versions and restores one", async () => {
    const revertTo = vi.fn(async () => null);
    const h = host({
      loadVersions: async () => [
        { version: 2, source: "chat", summary: "added k", createdAt: new Date(), config: config() },
        { version: 1, source: "create", summary: "created", createdAt: new Date(), config: config() },
      ],
      revertTo,
    });
    render(
      <BoardProvider board={{ ...board(), version: 2 }} catalogue={catalogue} host={h}>
        <VersionHistory />
      </BoardProvider>,
    );
    fireEvent.click(screen.getByTestId("history-toggle"));
    await waitFor(() => expect(screen.getByText("added k")).toBeTruthy());
    expect(screen.queryByTestId("restore-2")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-1"));
    });
    expect(revertTo).toHaveBeenCalledWith(1);
  });

  it("shows a version read-only on a click, and a restore shows the board it made", async () => {
    const v1 = config();
    const v2 = applyOps(v1, [{ op: "set_title", title: "Renamed" }], catalogue);
    if (!v2.ok) throw new Error(v2.error);
    const restored = { ...board(v1), version: 3 };
    const onEdit = vi.fn();
    const h = host({
      loadVersions: async () => [
        { version: 2, source: "chat", summary: "renamed", createdAt: new Date(), config: v2.config },
        { version: 1, source: "create", summary: "created", createdAt: new Date(), config: v1 },
      ],
      revertTo: vi.fn(async () => restored),
    });
    function Title() {
      const { board: b, editable } = useBoard();
      return <h1 data-testid="title" data-editable={String(editable)}>{b.config.title} v{b.version}</h1>;
    }
    render(
      <BoardProvider board={{ ...board(v2.config), version: 2 }} catalogue={catalogue} host={h} onEdit={onEdit}>
        <Title />
        <VersionHistory />
      </BoardProvider>,
    );
    fireEvent.click(screen.getByTestId("history-toggle"));
    await waitFor(() => expect(screen.getByTestId("version-1")).toBeTruthy());
    fireEvent.click(screen.getByTestId("version-1"));
    expect(screen.getByTestId("title").textContent).toBe("Fixture board v1");
    expect(screen.getByTestId("title").dataset.editable).toBe("false");
    expect(screen.getByTestId("history-toggle").textContent).toContain("viewing v1");
    fireEvent.click(screen.getByTestId("version-2"));
    expect(screen.getByTestId("title").textContent).toBe("Renamed v2");
    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-1"));
    });
    expect(screen.getByTestId("title").textContent).toBe("Fixture board v3");
    expect(screen.getByTestId("title").dataset.editable).toBe("true");
    expect(onEdit).toHaveBeenCalledWith(restored);
  });
});

describe("formatting", () => {
  it("formats by kind", () => {
    expect(formatValue(0.256, "percent")).toBe("25.6%");
    expect(formatValue(1234.5, "currency", { currency: "USD" })).toBe("$1,235");
    // An amount under one keeps two significant digits rather than reading as nothing.
    expect(formatValue(0.004452, "currency", { currency: "USD" })).toBe("$0.0045");
    expect(formatValue(0.22, "currency", { currency: "USD" })).toBe("$0.22");
    expect(formatValue(0.1023, "currency", { currency: "USD" })).toBe("$0.10");
    expect(formatValue(0.004452, "number")).toBe("0.0045");
    expect(formatValue(12345678, "compact")).toBe("12.3M");
    expect(formatValue(null, "number")).toBe("—");
    expect(formatDelta(-0.1234)).toBe("-12.3%");
  });
});
