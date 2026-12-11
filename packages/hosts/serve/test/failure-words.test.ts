// What a person reads when a turn's tries fail: the model gets the full technical message in the tool result (it
// needs it to recover), the audit line keeps it word for word, and the person gets a short line in their language.
// The stub model asks one query that fails, then stops without a word, so the server writes the closing line.
import { type Server, createServer } from "node:http";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { sourceErrorOf } from "@lenspack/engine";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type AuditEvent, type Host, type Provider, buildProvider, configSchema, createApp, openConfig, registerLlmAdapter } from "../src";

const pack = fileURLToPath(new URL("../../../../examples/tickets/pack.yaml", import.meta.url));
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const stream = (parts: unknown[]) => ({
  stream: new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(p);
      c.close();
    },
  }),
});

// One query, then silence: the model stops with no text after the tool result.
function oneTry(input: unknown) {
  let step = 0;
  return new MockLanguageModelV4({
    doStream: async () =>
      stream(
        step++ === 0
          ? [{ type: "tool-call", toolCallId: `c${Math.random().toString(36).slice(2)}`, toolName: "query", input: JSON.stringify(input) }, { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage }]
          : [{ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage }],
      ),
  });
}

type Part = { type: string; delta?: string; output?: { ok?: boolean; error?: string; errorKind?: string } };

describe("failures, in the person's language", () => {
  const servers: Server[] = [];
  let host: Host;
  let down: Host;
  let close: () => Promise<void>;
  let n = 0;

  beforeAll(async () => {
    const opened = await openConfig(configSchema.parse({ sources: { data: { url: "duckdb::memory:" } }, packs: [{ pack, source: "data" }] }), tmpdir());
    host = opened.hosts[0]!;
    close = opened.close;
    // The same pack over a source that cannot be reached.
    down = { ...host, name: "down", connector: { ...host.connector, execute: async () => Promise.reject(sourceErrorOf("connect ECONNREFUSED 10.1.2.3:5432")) } };
  });
  afterAll(async () => {
    for (const s of servers) s.close();
    await close();
  });

  const turn = async (on: Host, input: unknown, text: string, extra: Record<string, unknown> = {}) => {
    const name = `f${++n}`;
    const model = oneTry(input);
    registerLlmAdapter({ kind: `failure-${name}`, defaultBaseUrl: "mock:", build: () => model });
    const providers: Provider[] = [{ ...buildProvider({ name, kind: `failure-${name}`, model: "m" }), available: true }];
    const audited: AuditEvent[] = [];
    const server = createServer(createApp([host, down], { providers, review: () => false, audit: (e) => audited.push(e) }));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    await on.store.create({ id: name, pack: on.pack, title: "Tickets" });
    const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/${on.name}/${name}/chat`, {
      method: "POST",
      body: JSON.stringify({ messages: [{ id: "u1", role: "user", parts: [{ type: "text", text }] }], ...extra }),
    });
    const parts = (await res.text())
      .split("\n")
      .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
      .map((l) => JSON.parse(l.slice(6)) as Part);
    const reply = parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("");
    const output = parts.find((p) => p.type === "tool-output-available")?.output;
    const detail = JSON.parse(audited.find((e) => e.action === "chat-turn")!.detail!) as { answer: string; refusals: string[] };
    return { reply, output, detail };
  };

  const REFUSED = { query_kind: "value", measure: "ticketz" };

  it("a refusal: the model reads it all, the audit keeps it all, the person reads one French line", async () => {
    const t = await turn(host, REFUSED, "Combien de tickets ce mois-ci ?", { language: "fr" });
    // The model's copy: the full technical refusal and its kind.
    expect(t.output).toMatchObject({ ok: false, errorKind: "refused", error: expect.stringMatching(/ticketz/) });
    // The person's: short, in French, without the technical words.
    expect(t.reply).toBe("Je n'ai pas pu répondre à cela avec le pack « tickets ». Essayez de poser la question autrement.");
    expect(t.reply).not.toMatch(/ticketz|Refused/);
    // The audit line keeps the refusal word for word.
    expect(t.detail.refusals).toEqual([`query: ${t.output!.error}`]);
    expect(t.detail.answer).toBe(t.reply);
  });

  it("follows the language of the question when none is picked, and the panel's language after that", async () => {
    expect((await turn(host, REFUSED, "Quelle est la couverture des tickets ouverts cette semaine ?", { language: "auto" })).reply).toMatch(/^Je n'ai pas pu répondre/);
    expect((await turn(host, REFUSED, "?", { language: "auto", uiLanguage: "pt" })).reply).toBe('Não consegui responder a isto com o pack "tickets". Tente perguntar de outra forma.');
  });

  it("a source that cannot be reached: the person is told to try again shortly, in their language", async () => {
    const t = await turn(down, { query_kind: "value", measure: "tickets" }, "?", { uiLanguage: "hi" });
    expect(t.output).toMatchObject({ ok: false, errorKind: "unreachable", error: "The data source is unreachable (connection refused). The data could not be read; try again shortly." });
    expect(t.reply).toBe("अभी डेटा स्रोत से डेटा नहीं पढ़ा जा सका। थोड़ी देर में फिर कोशिश करें।");
    expect(t.detail.refusals[0]).toMatch(/^query: The data source is unreachable \(connection refused\)/);
  });
});
