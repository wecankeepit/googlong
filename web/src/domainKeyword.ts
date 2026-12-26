/**
 * Client side of the `corpusKeywordSearch` callable (functions-corpus/src/corpusKeywordSearch.ts):
 * the domain page's default search. It calls no model; the answer's shape is keywordView.ts's.
 */
import { getApp } from "firebase/app";
import { getFunctions, httpsCallable } from "firebase/functions";
import "./firebase";
import type { KeywordAnswer, KeywordRequest } from "./keywordView.ts";

export const keywordFn = httpsCallable<KeywordRequest, KeywordAnswer>(getFunctions(getApp(), "us-central1"), "corpusKeywordSearch", { timeout: 120_000 });

export async function runKeywordSearch(req: KeywordRequest): Promise<KeywordAnswer> {
  return (await keywordFn(req)).data;
}

/**
 * Ask the cloud to load a domain's index ahead of its first search (PLAN, "The index is loaded when the page opens").
 * Nothing is shown for it: a failure is in the cloud's log, and the search then loads the index itself.
 */
export function warmDomainSearch(domain: string): void {
  keywordFn({ domain, query: "", warm: true }).catch(() => undefined);
}
