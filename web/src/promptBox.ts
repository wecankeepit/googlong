import { startSite } from "./wikiware/site.js";

let started = false;

/**
 * The row at the foot of the page, for asking about googlong or changing how it looks (wikiware/, shared by several sites).
 *
 * `own` is whether the page shows someone's own searches. Then the box, the record of the visit and the model get the shape of the
 * page and no words from it. That is every page but the example. It is decided once a visit, which is why signing in loads the page anew (App.tsx).
 */
export function startPromptBox(own: boolean, signedIn = own) {
  if (started) return;
  started = true;
  const words = own ? "public" : "all";
  startSite({
    name: "googlong",
    server: "https://us-central1-your-project-id.cloudfunctions.net/wikiware",
    room: "site",
    answers: ".shellMain",
    story: "/story.json",
    words,
    watch: { words },
    // What spends money or an AI plan, what asks for a decision, and what went wrong: no change may hide or fake these.
    protect: [".picker", ".pickerPanel", ".seats", ".replaced", ".error", ".exampleAbout button"],
    suggestions: signedIn ? [] : ["What is this?", "Make the titles larger and serif", "How are the reading times measured?"],
  });
}
