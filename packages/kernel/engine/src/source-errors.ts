// What the model (and so the person asking) hears when a source fails. A database driver's own
// message names hosts, ports and URLs inside the deployment. When the source can't be reached the
// model gets "unreachable" and a reason it can act on; any other failure keeps its wording with
// addresses taken out. Each Source keeps the raw message for its own log.

const REASONS: [RegExp, string][] = [
  [/connection refused|ECONNREFUSED|errno 111\b/i, "connection refused"],
  [/name or service not known|getaddrinfo|ENOTFOUND|EAI_AGAIN|temporary failure in name resolution|nodename nor servname|could not resolve host|errno -[23]\b/i, "host not found"],
  [/timed out|timeout|ETIMEDOUT|deadline exceeded/i, "timed out"],
  [/ECONNRESET|connection reset|broken pipe|connection aborted|remote end closed|server closed the connection/i, "connection dropped"],
  [/max retries exceeded|failed to establish a new connection|NewConnectionError|network is unreachable|no route to host|EHOSTUNREACH|ENETUNREACH/i, "no connection"],
  [/authentication failed|password authentication failed|invalid credentials|AUTHENTICATION_FAILED/i, "sign-in refused"],
];

/** Takes out URLs, host:port pairs, IP addresses and quoted host= values. */
export function scrubAddresses(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'")]+/gi, "[address]")
    .replace(/\bhost\s*=\s*['"]?[^\s'",)]+['"]?/gi, "host=[address]")
    .replace(/\bport\s*=\s*\d+/gi, "port=[port]")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "[address]")
    .replace(/\[[0-9a-f:]{3,}\](?::\d+)?/gi, "[address]")
    // host:port, where the host has a letter in it (so a time like 10:05 stays).
    .replace(/\b(?=[a-z0-9.-]*[a-z])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?:\d{2,5}\b/gi, "[address]");
}

/** The reason class of a connection failure, or null when the error is something else (a bad query, a refusal). */
export function unreachableReason(message: string): string | null {
  for (const [re, reason] of REASONS) if (re.test(message)) return reason;
  return null;
}

/** What to say for a failed query: a timeout or an unreachable source by its reason, anything else scrubbed of addresses. */
export function sourceMessage(raw: string, reason: string | null = unreachableReason(raw)): string {
  if (reason === "timed out") return "The data source did not answer in time (timed out). A narrower question may work, or try again shortly.";
  if (reason) return `The data source is unreachable (${reason}). The data could not be read; try again shortly.`;
  return scrubAddresses(raw);
}

/**
 * What kind of failure a step met, for the words a person is shown (the model and the audit log keep the full
 * message): a refusal of the question as asked ("refused"), one of the compute rules ("compute"), a source that
 * could not be reached ("unreachable"), one that took too long ("timeout"), or a source that answered with an error
 * ("failed").
 */
export type FailureKind = "refused" | "compute" | "unreachable" | "timeout" | "failed";

/** A failed source call, said without addresses (sourceMessage), with its kind and whether trying again may help. */
export class SourceError extends Error {
  constructor(
    message: string,
    public readonly kind: "unreachable" | "timeout" | "failed",
    /** A source out of reach for a moment (no connection, a gateway error), not a refused sign-in or a timeout. */
    public readonly transient: boolean,
  ) {
    super(message);
    this.name = "SourceError";
  }
}

/** The SourceError for a failed source call: `reason` is the unreachable reason, when there is one. */
export function sourceErrorOf(raw: string, reason: string | null = unreachableReason(raw)): SourceError {
  const kind = reason === "timed out" ? "timeout" : reason === "sign-in refused" ? "failed" : reason ? "unreachable" : "failed";
  return new SourceError(sourceMessage(raw, reason), kind, kind === "unreachable");
}

/**
 * The kind of a failure a tool caught: a SourceError says its own; any other error is a refusal of the question as
 * asked, unless its words are those of a source out of reach (a source that throws plain errors).
 */
export function failureKind(e: unknown): Exclude<FailureKind, "compute"> {
  if (e instanceof SourceError) return e.kind;
  const message = e instanceof Error ? e.message : String(e);
  if (/^The data source did not answer in time/.test(message)) return "timeout";
  if (/^The data source is unreachable/.test(message)) return "unreachable";
  const reason = e instanceof Error && e.name !== "ResolveError" ? unreachableReason(message) : null;
  return reason === "timed out" ? "timeout" : reason && reason !== "sign-in refused" ? "unreachable" : "refused";
}
