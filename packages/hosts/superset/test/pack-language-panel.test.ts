// @vitest-environment jsdom
// A pack's own default language in the chat panel: the panel asks /_superset/info for the board it is on, and starts in
// the language the server answers for that board's pack. The person's own pick, and Superset's language, still come
// first; the server works out the pack's default over the deployment's (pack-language.test.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const web = (f: string) => readFileSync(join(__dirname, "..", "web", f), "utf8");

function supersetLocale(locale: string | null) {
  document.body.innerHTML = "";
  if (locale) {
    const app = document.createElement("div");
    app.id = "app";
    app.dataset.bootstrap = JSON.stringify({ common: { locale } });
    document.body.append(app);
  }
}
// The server's answer: board superset-7 is in a pack whose own default is English; any other board, and no board, get
// the deployment's French.
const DEFAULT_BY_BOARD: Record<string, string> = { "superset-7": "en" };
const asked: string[] = [];
function serverAnswers() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = new URL(String(url));
      const info = u.pathname.endsWith("/_superset/info");
      if (info) asked.push(u.search);
      const body = info ? { features: {}, speech: { enabled: false }, language: { default: DEFAULT_BY_BOARD[u.searchParams.get("board") ?? ""] ?? "fr", offer: ["en", "fr", "pt"] } } : {};
      return { ok: true, status: 200, json: async () => body, body: null, text: async () => "" };
    }),
  );
}
function mountOn(board: string) {
  delete (window as unknown as Record<string, unknown>).LenspackChat;
  new Function(web("chat.js"))();
  const root = document.createElement("div");
  document.body.append(root);
  (window as unknown as { LenspackChat: { mount(r: HTMLElement, o: unknown): unknown } }).LenspackChat.mount(root, { api: "http://x/lenspack", pack: "p", board });
  return root;
}
const button = (root: HTMLElement) => root.querySelector(".lpc-lang > button")!.textContent!.replace(/\s+/g, " ").trim();

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  asked.length = 0;
  serverAnswers();
});

describe("a pack's own default language in the panel", () => {
  it("asks for the board it is on, and starts in that board's pack's default", async () => {
    supersetLocale(null);
    const a = mountOn("superset-7");
    await vi.waitFor(() => expect(button(a)).toBe("Auto · EN ▾"));
    expect(asked).toContain("?board=superset-7");
    const b = mountOn("superset-8");
    await vi.waitFor(() => expect(button(b)).toBe("Auto · FR ▾"));
  });

  it("puts Superset's language before the pack's default", async () => {
    supersetLocale("pt");
    const a = mountOn("superset-7");
    await vi.waitFor(() => expect(asked).toContain("?board=superset-7"));
    await vi.waitFor(() => expect(button(a)).toBe("Auto · PT ▾"));
  });

  it("puts the person's own pick before both", async () => {
    supersetLocale(null);
    localStorage.setItem("lenspack-voice", JSON.stringify({ lang: "fr" }));
    const a = mountOn("superset-7");
    await vi.waitFor(() => expect(asked).toContain("?board=superset-7"));
    await vi.waitFor(() => expect(button(a)).toBe("FR ▾"));
  });
});
