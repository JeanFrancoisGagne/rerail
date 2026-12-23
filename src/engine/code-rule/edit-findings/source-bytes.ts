/**
 * The largest source file the repository walk reads, and the most bytes a check reads of one file from disk. A module
 * of its own so that the `.rerail` checks, which the code rule enforcer loads, take it without loading the enforcer;
 * the enforcer gives it on to its own importers.
 */
export const MAX_SOURCE_BYTES = 32_000_000;
