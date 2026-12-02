// Earlier replies sent back as words only. A chat panel that keeps only the text of each reply (the Superset panel
// does) sends the conversation back with no tool calls behind the earlier figures, and the model then "corrected"
// replies that had been checked. Each turn's record keeps what it queried and changed under the key the panel sent
// the question with; the next turn's prompt says what each earlier reply was based on, and that the calls behind
// earlier replies are not shown. The reviewer is told the same. On Auto, the reply follows the latest message's
// language, named in the prompt. The model is a stub.
import { mkdtempSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { openDuckdb } from "@lenspack/sql/duckdb";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { seed } from "../../../../examples/commerce/seed";

import { type Host, type Provider, REVIEW_PROMPT, buildProvider, configSchema, createApp, explainFrom, fixPrompt, openConfig, registerLlmAdapter, reviewTurn } from "../src";

const commerce = fileURLToPath(new URL("../../../../examples/commerce/", import.meta.url));
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 2, text: 2, reasoning: 0 } };
const stream = (parts: unknown[]) => ({
  stream: new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(p);
      c.close();
    },
  }),
});
const tool = (toolName: string, input: unknown) => [
  { type: "tool-call", toolCallId: `c${Math.random().toString(36).slice(2)}`, toolName, input: JSON.stringify(input) },
  { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage },
];
const say = (text: string) => [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: text }, { type: "text-end", id: "t" }, { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage }];

const TOP = { query_kind: "breakdown", measure: "revenue", dimension: "country", limit: 3, filters: "channel = web", time_from: "2026-08-01T00:00:00Z", time_to: "2026-09-01T00:00:00Z" };
const user = (id: string, text: string) => ({ id, role: "user", parts: [{ type: "text", text }] });
// As the Superset panel keeps a reply: its words, and the key its question was sent with.
const reply = (id: string, text: string, turnKey?: string) => ({ id, role: "assistant", parts: [{ type: "text", text }], ...(turnKey ? { metadata: { turnKey } } : {}) });

describe("earlier replies sent back as words only", () => {
  const dir = mkdtempSync(join(tmpdir(), "lenspack-earlier-"));
  let server: Server;
  let host: Host;
  let close: () => Promise<void>;
  let base: string;
  const script: unknown[][] = [];
  const calls: { system: string; messages: { role: string; content: unknown }[] }[] = [];

  beforeAll(async () => {
    const db = await openDuckdb(join(dir, "commerce.duckdb"));
    await seed(db.writer, "duckdb", { orders: 300 });
    await db.close();
    const opened = await openConfig(configSchema.parse({ sources: { data: { kind: "duckdb", path: join(dir, "commerce.duckdb") } }, packs: [{ pack: `${commerce}pack.yaml`, source: "data", now: "2026-09-01T00:00:00Z" }] }), dir);
    host = opened.hosts[0]!;
    close = opened.close;
    const model = new MockLanguageModelV4({
      doStream: async (o: { prompt: { role: string; content: unknown }[] }) => {
        calls.push({ system: o.prompt.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n"), messages: o.prompt.filter((m) => m.role !== "system") });
        return stream(script.shift() ?? say("Done."));
      },
    });
    registerLlmAdapter({ kind: "earlier-stub", defaultBaseUrl: "mock:", build: () => model });
    const providers: Provider[] = [{ ...buildProvider({ name: "stub", kind: "earlier-stub", model: "m", pricing: { input: 1, output: 2 } }), available: true }];
    // The answer card is off: what a turn queried is kept for the next turn either way.
    server = createServer(createApp([host], { providers, review: () => false, explain: () => explainFrom(false) }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/${host.name}`;
    for (const id of ["talk", "other"]) {
      await host.store.create({ id, pack: host.pack, title: "Shop" });
      expect((await host.store.patch({ id, ops: [{ op: "add_widget", id: "n", widget: { kind: "text", title: "Note", body: "A note" }, placement: { place: "bottom", width: "third" } }], catalogue: host.catalogue!, source: "seed" })).ok).toBe(true);
    }
  });
  afterAll(async () => {
    server.close();
    await close();
  });

  const ask = async (board: string, messages: unknown[], turnKey?: string) => {
    const res = await fetch(`${base}/${board}/chat`, { method: "POST", body: JSON.stringify({ messages, language: "auto", ...(turnKey ? { turnKey } : {}) }) });
    await res.text();
    return calls.at(-1)!;
  };

  it("tells the next turn what each earlier reply queried and changed, and that the calls behind them were made", async () => {
    // Turn 1 queries; turn 2 removes a widget. Each is sent with its own key.
    script.push(tool("query", TOP), say("India led web revenue in August."));
    const q1 = "top countries for web revenue in August";
    await ask("talk", [user("u1", q1)], "key-earlier-0001");
    script.push(tool("remove_widget", { id: "n" }), say("I removed the note."));
    await ask("talk", [user("u1", q1), reply("a1", "India led web revenue in August.", "key-earlier-0001"), user("u2", "remove the note")], "key-earlier-0002");
    expect((await host.store.get("talk"))!.version).toBe(3);

    // Turn 3, in French, with the earlier replies as words only.
    script.push(say("D'accord."));
    const t3 = await ask("talk", [user("u1", q1), reply("a1", "India led web revenue in August.", "key-earlier-0001"), user("u2", "remove the note"), reply("a2", "I removed the note.", "key-earlier-0002"), user("u3", "Et par pays, quelle est la part du web ?")], "key-earlier-0003");

    // The model reads the earlier replies with no tool calls behind them...
    const assistant = t3.messages.filter((m) => m.role === "assistant");
    expect(assistant).toHaveLength(2);
    expect(JSON.stringify(assistant)).not.toMatch(/tool-call/);
    // ...and the prompt says what they were based on, from the turns' own records.
    expect(t3.system).toContain("EARLIER REPLIES IN THIS CHAT:");
    expect(t3.system).toContain("Those calls were made: an earlier figure is not unchecked, and an earlier change is not unmade, because no tool call is visible.");
    expect(t3.system).toContain("never say you had not queried a figure or had not checked it");
    expect(t3.system).toContain("Reply to “top countries for web revenue in August”: queried Revenue (the pack's approved measure “revenue”), for Sales channel = web, from 1 to 31 August 2026, grouped by country, top 3 by value; board unchanged.");
    expect(t3.system).toContain("Reply to “remove the note”: no data queried; saved board v2 → v3: removed “Note”.");
    // The latest message is French: the prompt names it, though the chat so far was English.
    expect(t3.system).toContain("The user's latest message is in French: write this reply in French");
  });

  it("finds a record only on the board it was made on, for the person who asked; without one it still says the calls were made", async () => {
    script.push(say("Fine."));
    const t = await ask("other", [user("u1", "top countries for web revenue in August"), reply("a1", "India led web revenue in August.", "key-earlier-0001"), user("u2", "and by channel?")]);
    expect(t.system).toContain("Those calls were made");
    expect(t.system).toContain("Reply to “top countries for web revenue in August”: no record kept");
    expect(t.system).not.toContain("queried Revenue");
    // A reply with no key at all: the rule, and no list.
    script.push(say("Fine."));
    const bare = await ask("other", [user("u1", "how many orders?"), reply("a1", "There were 300 orders."), user("u2", "and what is the revenue?")]);
    expect(bare.system).toContain("Those calls were made");
    expect(bare.system).not.toContain("What each earlier reply was based on");
    // The language: an English question is answered in English.
    expect(bare.system).toContain("The user's latest message is in English");
  });

  it("says nothing about earlier replies on a conversation's first question", async () => {
    script.push(say("Fine."));
    const first = await ask("other", [user("u1", "how many orders last month?")]);
    expect(first.system).not.toContain("EARLIER REPLIES");
  });
});

describe("the reviewer and earlier turns", () => {
  it("is told that a figure or change from an earlier turn, with no call shown for it, is no finding", async () => {
    let system = "";
    let prompt = "";
    const model = new MockLanguageModelV4({
      doGenerate: async (o: { prompt: { role: string; content: unknown }[] }) => {
        system = o.prompt.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
        prompt = JSON.stringify(o.prompt.filter((m) => m.role !== "system"));
        return { content: [{ type: "text", text: '{"findings": [], "note": "fine"}' }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
      },
    });
    const r = await reviewTurn(model, { catalogue: "PACK", instruction: "and by region?", before: "B", after: "B", receipt: "" });
    expect(r.satisfied).toBe(true);
    expect(system).toBe(REVIEW_PROMPT);
    expect(system).toContain("The conversation's earlier turns were answered with queries and edits you are not shown; BEFORE already includes every change they made.");
    expect(system).toContain("is not a finding of any severity, and never a reason to call an earlier answer unchecked or wrong");
    // It judges this turn: the request, the boards and the receipt, never the earlier replies' words.
    expect(prompt).toContain("INSTRUCTION:\\nand by region?");
    expect(prompt).not.toContain("Reply to");
  });

  it("a fix round corrects this turn's change and says nothing of earlier replies", () => {
    const p = fixPrompt([{ severity: "material", widget: "w1", problem: "double counted", forUser: "It counted twice." }]);
    expect(p).toContain("the change you made in this turn");
    expect(p).toContain("Say nothing about replies from earlier turns.");
    expect(p).toContain("in the language of their latest message");
  });
});
