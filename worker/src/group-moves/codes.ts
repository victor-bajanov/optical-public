// The body.warnings codes group-cost moves write, in one place so the writer
// (orchestrate.ts) and the readers (the plan mail's model) can't drift.

/** The body.warnings code of a displaced meeting with no common slot this
 *  week (G-D18): `"<title>: unresolved_clash"`. */
export const UNRESOLVED_CLASH_CODE = "unresolved_clash";
