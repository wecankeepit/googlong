/** A device that is touched has no "/" key to press. */
export const SEARCH_HINT = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches ? "search…" : "search…  (press / to focus)";
