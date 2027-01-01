# googlong

**Source snapshot**: a point-in-time copy of the working googlong codebase with secrets and
project-specific identifiers removed.

googlong is a search app for someone who knows how long they have. It asks many sources at once,
works out **how long each result takes to read, watch or hear**, and lets you sort and filter by that.

Try it: <https://googlong.web.app>. No account is needed: it asks the sources that take no key (Wikipedia, papers,
books, podcasts, videos, TV news, the Internet Archive and some small websites), and free AI grades what they found. Add your own keys for
Google's results, YouTube and films; they stay in your browser and are sent along with each search, never stored. A finished example
is at <https://googlong.web.app/?example>: essays by reading time, and a map of a whole site.

This is not a maintained open-source project. There is no issue tracker, no PR workflow, and no
guarantee of updates.

## What it does

- **One search, twelve sources**: web, news, video, spoken captions, podcasts, papers, books, film,
  television news and the Internet Archive among them.
- **Every hit gets a length.** It is measured from the text where there is text, taken from a public
  catalogue where there is one (Crossref, OpenAlex, Open Library, Wikidata, Apple Podcasts), and
  otherwise estimated for its kind, with the evidence shown. A slider hides what doesn't fit.
- **Results are graded** against your question by a model, twice for the best of them, and the
  reason is on each card.
- **Curated search**: limit a search to your own list of domains, channels, films or authors, and
  choose how far down the list to go.
- **A whole domain as a library.** Open `/<domain>` to list every file the public archives hold for it
  (Common Crawl, the Wayback Machine, the End of Term archive), keep the text, search it by keyword or
  with a model that reads everything, and draw it as a map that you can regroup and zoom.
- **Changeable by whoever uses it.** The row at the foot of the page answers questions about the app
  and changes how it looks, in your browser only.

## What is in the repo

- **web/**: the web app (Vite, React, TypeScript). `web/src/example/` is the finished example at
  `/?example`; `web/harness/` holds pages for looking at one part without signing in.
- **functions/**: search, lengths, grading, listing and cloning (Firebase Cloud Functions).
- **functions-corpus/**: the large jobs, with DuckDB: merging a listing of millions of files, the keyword
  index, the map, and a worker (`src/archive/`) that a computer at home can run to ask the archives politely.
  Its comments call that computer "the mini".
- **functions-wikiware/**: the one function behind the row at the foot of the page.

Some comments point to notes (`PLAN.md` and others) that are not in this snapshot, or name companion
programs such as onebrowser and bloomwinnow. Those are optional and switched off by default. Tests that need captured
search results are left out, and so is a separate module on biographies.

## Run your own

You need Node.js 22 and a Firebase project on the Blaze plan with Google sign-in switched on.

1. Put your project's name in `.firebaserc`, and replace `your-project-id` and `000000000000` (the project's
   number) across the repo. Fill in the web configuration in `web/src/firebase.ts`.
2. In `functions/src/common.ts`, replace `you@example.com` with the address that may sign in.
3. Copy `functions/.env.example` to `functions/.env`.
4. Set the secrets with `firebase functions:secrets:set`: `EXA_API_KEY`, `SERPER_API_KEY`, `GEMINI_API_KEY`, `YOUTUBE_API_KEY`,
   `BOOKS_API_KEY`, `FILMOT_RAPIDAPI_KEY`, `VIMEO_ACCESS_TOKEN`, `MARGINALIA_API_KEY`, `OPENALEX_API_KEY` and
   `BLOOMWINNOW_API_KEY`. All must exist for a deploy; put `unset` for a source you don't use.
   Grades and summaries for the address in step 2 are asked through bloomwinnow, which gives them to AI subscriptions. Without it, sign in
   with another address and add a Gemini key on the page.
5. For the prompt row, put `OPENROUTER_SEAL=` and 64 random hexadecimal characters in `functions-wikiware/.env`.
   Visitors then use an AI account of their own.
6. For domains, create a storage bucket called `domain-corpora-<project number>`.
7. For visitors, signed in or not, create a second Firestore database called `visitors`
   (`firebase firestore:databases:create visitors --location=<where yours is>`), and copy your curated lists into it, if you
   have any, with `functions/scripts/copy-lists.mjs`. What visitors can cost you in a day is `DAILY` in `functions/src/lane.ts`.
   Their results are graded with a Gemini key of their own; free AI needs a gateway like bloomwinnow's, named in
   `functions-wikiware/wikiware.settings.js`. To let nobody else in, leave the function `visitor` undeployed.
8. Run `npm ci` in each of the four folders, then `firebase deploy --only functions` and `firebase deploy --only hosting`.

To look at the app without any of that: `cd web && npm ci && npm run dev`.

## Tests

Run `npm test` in each of the four folders.

## Reading the archives

Common Crawl and the Internet Archive are shared, and free because people are careful with them. The
listing and cloning code paces itself, stops when it is told to, and says who it is. Put your own
address in its User-Agent, and keep the limits.
