// A download from the board API: the file is fetched (so a refusal shows as a message, not as a
// page or a saved error), then handed to the browser to save under the name the server gave it.

/** The file name in a Content-Disposition header: the UTF-8 one if given, else the plain one. */
export function fileNameOf(disposition: string | null): string | null {
  if (!disposition) return null;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  if (utf8) {
    try {
      return decodeURIComponent(utf8);
    } catch {
      // A malformed name: the plain one below.
    }
  }
  return /filename="([^"]+)"/i.exec(disposition)?.[1] ?? null;
}

export async function download(path: string): Promise<void> {
  const r = await fetch(`/api${path}`);
  if (!r.ok) {
    const body = (await r.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `${r.status} ${r.statusText}`);
  }
  const name = fileNameOf(r.headers.get("content-disposition")) ?? "export";
  const href = URL.createObjectURL(await r.blob());
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

/** The query string of a widget's download: the widget, the format and the board's selections. */
export const widgetExportPath = (base: string, id: string, format: string, selections: Record<string, string>) =>
  `${base}/export?${new URLSearchParams({ widget: id, format, ...Object.fromEntries(Object.entries(selections).filter(([, v]) => v).map(([k, v]) => [`f_${k}`, v])) })}`;

/** The query string of a chat answer's download: its query as it ran, and when. */
export const queryExportPath = (base: string, call: { query: unknown; now?: string; description?: string }, format: string) =>
  `${base}/export?${new URLSearchParams({ q: JSON.stringify(call.query), format, ...(call.now ? { now: call.now } : {}), ...(call.description ? { title: call.description.slice(0, 80) } : {}) })}`;
