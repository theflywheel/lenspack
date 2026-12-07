// @vitest-environment jsdom
// The floating panel moves when its header is dragged, but a press on a control in the header (the language menu's
// choices, its "Hold for" list, the buttons) does what that control does: it never starts a drag, so a list opens.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const web = (f: string) => readFileSync(join(__dirname, "..", "web", f), "utf8");
const reply = (url: string) =>
  url.includes("/_superset/bind") ? { board: "superset-6", title: "Board" }
  : url.includes("/_superset/info") ? { pack: "p", examples: [], panel: "float", speech: { enabled: true } }
  : { ok: true };

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  delete (window as unknown as Record<string, unknown>).__lenspackOverlay;
  delete (window as unknown as Record<string, unknown>).LenspackChat;
  window.history.pushState({}, "", "/superset/dashboard/6/");
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1400 });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () => reply(String(url)), body: null, text: async () => "" })));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openFloatingPanel() {
  new Function(web("chat.js"))();
  Object.defineProperty(document, "currentScript", { configurable: true, value: { src: "http://x/lenspack/overlay.js" } });
  new Function(web("overlay.js"))();
  await vi.advanceTimersByTimeAsync(50);
  (document.querySelector(".lpo-btn") as HTMLButtonElement).click();
  await vi.advanceTimersByTimeAsync(50);
  const head = document.querySelector(".lpc-head") as HTMLElement;
  expect(head).toBeTruthy();
  return head;
}
const press = (target: Element) => {
  const e = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 });
  target.dispatchEvent(e);
  return e.defaultPrevented;
};

describe("dragging the floating panel by its header", () => {
  it("starts on the header itself", async () => {
    const head = await openFloatingPanel();
    expect(press(head)).toBe(true);
  });

  it("never starts on the language menu's controls, so its lists open", async () => {
    const head = await openFloatingPanel();
    const menu = head.querySelector(".lpc-menu") as HTMLElement;
    expect(menu).toBeTruthy();
    const controls = Array.from(menu.querySelectorAll("input, select, label"));
    expect(controls.length).toBeGreaterThan(0);
    for (const c of controls) expect(press(c)).toBe(false);
    expect(press(head.querySelector(".lpc-lang button") as Element)).toBe(false);
  });
});
