// What a later turn is told about the conversation's earlier replies (earlier.ts), and the latest message's language
// under Auto (reuse/text.ts messageLanguage).
import { describe, expect, it } from "vitest";

import { EARLIER_LIMITS, earlierRepliesText, replyKeyOf } from "../src/earlier";
import { guessLanguage, messageLanguage } from "../src/reuse/text";
import type { TurnResult } from "../src/turns";

const user = (text: string) => ({ role: "user", parts: [{ type: "text", text }] });
const reply = (text: string, turnKey?: string) => ({ role: "assistant", parts: [{ type: "text", text }], ...(turnKey ? { metadata: { turnKey } } : {}) });

describe("earlierRepliesText", () => {
  const records: Record<string, TurnResult> = {
    "key-a-000001": { state: "done", from: 4, to: 4, queries: ["Visits by region, last week"], reply: "Region A led." },
    "key-b-000002": { state: "done", from: 4, to: 6, changes: { added: ["Visits by cycle"], removed: [], changed: [], other: false }, reply: "Added." },
    "key-c-000003": { state: "done", from: 6, to: 6, failed: true },
  };
  const recall = (k: string) => records[k];

  it("is empty on a first question, and for replies that carry their own tool calls", () => {
    expect(earlierRepliesText([user("how many visits?")], recall)).toBe("");
    const withTools = { role: "assistant", parts: [{ type: "tool-query", state: "output-available" }, { type: "text", text: "12." }] };
    expect(earlierRepliesText([user("how many?"), withTools, user("and last week?")], recall)).toBe("");
  });

  it("lists what each earlier reply queried and changed, oldest first, with the rule", () => {
    const t = earlierRepliesText([user("visits by region"), reply("Region A led.", "key-a-000001"), user("add a chart by cycle"), reply("Added.", "key-b-000002"), user("which cycle is behind?"), reply("…", "key-c-000003"), user("and now?")], recall);
    expect(t).toContain("EARLIER REPLIES IN THIS CHAT:");
    expect(t).toContain("an earlier figure is not unchecked");
    const lines = t.split("\n").filter((l) => l.startsWith("  - "));
    expect(lines).toEqual([
      "  - Reply to “visits by region”: queried Visits by region, last week; board unchanged.",
      "  - Reply to “add a chart by cycle”: no data queried; saved board v4 → v6: added “Visits by cycle”.",
      "  - Reply to “which cycle is behind?”: no data queried; board unchanged; the turn did not finish.",
    ]);
  });

  it("says when a reply's record is gone, and gives only the rule when no reply has a key", () => {
    expect(earlierRepliesText([user("q"), reply("a", "key-gone-0001"), user("q2")], recall)).toContain("Reply to “q”: no record kept");
    const bare = earlierRepliesText([user("q"), reply("a"), user("q2")], recall);
    expect(bare).toContain("Those calls were made");
    expect(bare).not.toContain("Reply to");
  });

  it("keeps to its limits: the latest replies, short questions", () => {
    const msgs = Array.from({ length: 12 }, (_, i) => [user(`${"long question ".repeat(20)}${i}`), reply("a", "key-a-000001")]).flat();
    const lines = earlierRepliesText([...msgs, user("last")], recall).split("\n").filter((l) => l.startsWith("  - "));
    expect(lines).toHaveLength(EARLIER_LIMITS.replies);
    expect(lines[0]!.length).toBeLessThan(EARLIER_LIMITS.questionChars + 120);
  });

  it("reads only a well-formed client key", () => {
    expect(replyKeyOf(reply("a", "key-a-000001"))).toBe("key-a-000001");
    expect(replyKeyOf(reply("a", "../x"))).toBeNull();
    expect(replyKeyOf({ role: "assistant", metadata: { turnKey: 5 } })).toBeNull();
  });
});

describe("messageLanguage", () => {
  it("names a message's language when its words say so clearly", () => {
    expect(messageLanguage("Et par cycle, où est-ce qu'on est en retard ?")).toBe("fr");
    expect(messageLanguage("And by cycle, where are we behind?")).toBe("en");
    expect(messageLanguage("Quantas visitas por região na semana passada?")).toBe("pt");
    expect(messageLanguage("आज कितनी खुराकें")).toBe("hi");
  });
  it("is null when unsure, while guessLanguage still falls back as before", () => {
    expect(messageLanguage("ok")).toBeNull();
    expect(guessLanguage("ok")).toBe("en");
    expect(guessLanguage("Combien de visites ?", "pt")).toBe("pt");
  });
});
