/**
 * Content classes (PLAN, "Step 2a: every file type in the listing"): what kind of file a listed URL
 * is. The code lives in `facets.ts`, which must import nothing because the web app imports it as
 * TypeScript source; this module re-exports it for the listing and the cloner.
 */
export { CLASS_LABEL, CONTENT_CLASSES, canHoldText, classOfMime, classOfPath, contentClass, isHtmlType, mimeBase, type ContentClass } from "./facets.js";
