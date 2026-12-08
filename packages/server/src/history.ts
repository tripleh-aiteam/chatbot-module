/**
 * What replaces an earlier assistant answer in MODEL INPUT when a source it used is no longer available to the user
 * (revoked, deleted, unknown provenance, or the upstream cannot confirm access). Stored conversations are not changed:
 * this is enforcement for future model calls, not erasure of what was already shown.
 */
export const WITHHELD_ANSWER = "[An earlier answer was withheld here because a source it used is no longer available to you.]";
