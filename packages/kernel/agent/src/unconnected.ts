// A board whose charts all read data the pack does not have: a host dashboard built on other datasets, opened where
// the assistant is shown everywhere. The host's store says so (BoardStore.unconnected); this is what the turn tells the
// model, so it says the dashboard's data isn't connected before answering, and never passes off figures from the
// pack's other data as being about this dashboard. A plain section of the board part, not a refusal: the person can
// still ask about the pack's data once told.

/** The board part's section for a board whose data isn't connected to the assistant. Empty otherwise. */
export function unconnectedText(unconnected: boolean | undefined, readOnly?: boolean): string {
  if (!unconnected) return "";
  return `\n\nTHIS DASHBOARD'S DATA IS NOT CONNECTED TO YOU:
Every chart on this board reads data you do not have (each one's note says its data isn't connected to the assistant). The data you can query, listed above, is about something else.
- Before answering any question about the data, say plainly, in one sentence, that this dashboard's data isn't connected to the assistant, so you can't answer about what its charts show.
- Never present a figure from the data you can query as being about this dashboard or its charts. If you go on to answer from that data, say which data the answer is from.${readOnly ? "" : "\n- Do not add widgets to this board unless the person asks for one after being told; then say which data it shows."}
- Asked to change one of its charts: say its data isn't connected to the assistant, so it can only be changed where the dashboard is made.`;
}
