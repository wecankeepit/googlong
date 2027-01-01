import { useState } from "react";
import { forgetMe, loadKeys, saveKeys, type KeyName, type Keys } from "./lane.ts";

/** What each key turns on, most useful first, and where its maker hands it out. */
const FIELDS: { name: KeyName; label: string; gives: string; at: string }[] = [
  { name: "serper", label: "Serper", gives: "Google results, videos, papers and films", at: "https://serper.dev/api-keys" },
  { name: "exa", label: "Exa", gives: "a second web index, and the text of pages that can't be read directly", at: "https://dashboard.exa.ai/api-keys" },
  { name: "gemini", label: "Gemini", gives: "suggested searches, summaries, and grades without waiting for free AI", at: "https://aistudio.google.com/apikey" },
  { name: "youtube", label: "YouTube Data API", gives: "YouTube's own search, with exact lengths", at: "https://console.cloud.google.com/apis/library/youtube.googleapis.com" },
  { name: "books", label: "Google Books API", gives: "Google's books in place of Open Library's", at: "https://console.cloud.google.com/apis/library/books.googleapis.com" },
  { name: "filmot", label: "Filmot (RapidAPI)", gives: "words spoken in videos", at: "https://rapidapi.com/search/filmot" },
  { name: "marginalia", label: "Marginalia", gives: "small and old websites, without sharing the public key's limit", at: "https://about.marginalia-search.com/article/api/" },
  { name: "vimeo", label: "Vimeo token", gives: "Vimeo's videos", at: "https://developer.vimeo.com/apps" },
  { name: "openalex", label: "OpenAlex", gives: "more lookups of papers a day", at: "https://openalex.org/settings/api" },
];

/**
 * A visitor's own keys. `data-private` because this is the one place on the page that holds a secret: the prompt box, its record of
 * the visit and the model never get what is in it.
 */
export function KeysPanel({ uid, onClose, onSaved, onForgotten }: { uid: string; onClose: () => void; onSaved: () => void; onForgotten: () => void }) {
  const [keys, setKeys] = useState<Keys>(() => loadKeys(uid));
  const [said, setSaid] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    try {
      saveKeys(uid, keys);
    } catch {
      setSaid("This browser doesn't let the page keep anything, so the keys can't be saved.");
      return;
    }
    onSaved();
    onClose();
  };
  const forget = async () => {
    if (!sure) return setSure(true);
    setSaid("deleting…");
    try {
      await forgetMe();
      saveKeys(uid, {});
      setKeys({});
      setSaid("Your keys and searches are deleted.");
      onForgotten();
    } catch (e) {
      setSaid(`Not deleted: ${e instanceof Error ? e.message : String(e)}`);
    }
    setSure(false);
  };
  return (
    <form className="keys" aria-label="your own keys" data-private onSubmit={save}>
      <h2>Search with your own keys</h2>
      <p>
        Each search service bills you directly, and most have a free allowance. Start with Serper or Exa, and add Gemini for summaries and
        quicker grades. What needs no key is asked either way: Wikipedia, papers, books,
        podcasts, PeerTube videos, the Internet Archive, TV news and some small websites.
      </p>
      <ul>
        {FIELDS.map((f) => (
          <li key={f.name}>
            <label htmlFor={`key-${f.name}`}>
              <strong>{f.label}</strong> <span className="muted">{f.gives}</span>
            </label>
            <span className="keyrow">
              <input
                id={`key-${f.name}`}
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={keys[f.name] ?? ""}
                onChange={(e) => setKeys({ ...keys, [f.name]: e.target.value })}
              />
              <a href={f.at} target="_blank" rel="noreferrer" aria-label={`get a ${f.label} key`}>
                get one
              </a>
            </span>
          </li>
        ))}
      </ul>
      <p>
        <strong>Where they are kept:</strong> only in this browser. They travel with each search to this site's server, which uses them for that search and
        doesn't store or log them. Without a Gemini key, free AI models grade the results: they get your search words and what was
        found, never a key. On another device you enter them again. Signing out leaves them here.
      </p>
      <p>
        <strong>What the server keeps:</strong> your searches and their results, so you can open them again: under your account, or,
        if you aren't signed in, under a random number that only this browser knows, until a week after your last search. The other people who use this
        site can't see them. Whoever runs the site could. The button below deletes them all; only a count of today's
        searches stays, for three days.
      </p>
      <div className="keysActions">
        <button type="submit" className="primary">
          save
        </button>
        <button type="button" onClick={onClose}>
          not now
        </button>
        <button type="button" className="ghost" onClick={() => void forget()}>
          {sure ? "yes, delete my keys and searches" : "delete my keys and searches"}
        </button>
      </div>
      {said && <p role="status">{said}</p>}
    </form>
  );
}
