import type { FailureKind } from "@lenspack/engine";
import { type LimitLanguage, limitLanguage } from "@lenspack/policy";

// What a person is told when a turn's tries all failed and the model said nothing: one short line in their
// language. The model has already read every full refusal (the tool results), and the turn's record and the audit
// log keep them word for word; the person needs only to know whether to ask differently or to wait.

const KINDS: ReadonlySet<string> = new Set<FailureKind>(["refused", "compute", "unreachable", "timeout", "failed"]);

/** The kinds of failure in a turn's tool results, in order (a result's errorKind, set by the tools). */
export function failureKinds(steps: { toolResults?: { output?: unknown }[] }[]): FailureKind[] {
  return steps.flatMap((s) => (s.toolResults ?? []).map((r) => (r.output as { errorKind?: unknown } | undefined)?.errorKind)).filter((k): k is FailureKind => typeof k === "string" && KINDS.has(k));
}

const LINES: Record<LimitLanguage, { asked: string; source: string }> = {
  en: { asked: 'I could not answer that with the "{pack}" pack. Try asking in another way.', source: "The data source could not be read just now. Please try again in a moment." },
  fr: { asked: "Je n'ai pas pu répondre à cela avec le pack « {pack} ». Essayez de poser la question autrement.", source: "La source de données n'a pas pu être lue pour le moment. Réessayez dans un instant." },
  hi: { asked: '"{pack}" पैक से मैं इसका जवाब नहीं दे सका। सवाल किसी और तरह से पूछकर देखें।', source: "अभी डेटा स्रोत से डेटा नहीं पढ़ा जा सका। थोड़ी देर में फिर कोशिश करें।" },
  pt: { asked: 'Não consegui responder a isto com o pack "{pack}". Tente perguntar de outra forma.', source: "Não foi possível ler a fonte de dados neste momento. Tente de novo dentro de instantes." },
};

/**
 * The closing line for a turn that ended on failures with no words from the model, in the first of `languages` the
 * lines are written in (a code such as "fr" or "pt-BR", or an Accept-Language header; else English). When the last
 * failure was the source's, it says to try again shortly; otherwise, to ask another way.
 */
export function failedTurnLine(kinds: FailureKind[], pack: string, ...languages: unknown[]): string {
  const lines = LINES[limitLanguage(...languages)];
  const last = kinds.at(-1);
  const source = last === "unreachable" || last === "timeout" || last === "failed";
  return (source ? lines.source : lines.asked).replace("{pack}", pack);
}
