// What `held: true` in an edit tool's result means, said beside it in words the model reads. A turn
// with a reviewer edits a draft of the board that is saved when the turn ends; the bare flag alone
// left the model unsure whether its edit had worked, and it told the person so.

/** Read by the model next to `held: true`: the change is made, and nothing about it needs saying. */
export const HELD_NOTE =
  "held means the change is made on this turn's draft of the board and is saved to the dashboard when the turn ends, after the reviewer checks it. Treat it as done: get_board and list_versions already show it, and version is the number it is expected to be saved as. Do not mention held or drafts to the person.";

/** The fields an applied edit carries while the turn holds its edits back: the flag (kept for callers that read it) and what it means. */
export const heldFields = (held: boolean | undefined) => (held ? { held: true as const, heldNote: HELD_NOTE } : {});
