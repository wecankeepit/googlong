/** What the shared wikiware files (wikiware/, ../web/src/wikiware/) need to know about this site. */
const ADDRESS = "https://your-project-id.web.app";

module.exports = {
    site: { address: ADDRESS, label: "googlong", origins: [ADDRESS, "https://your-project-id.firebaseapp.com"], back: "/" },

    /* Mixed into hashes and seals. Changing one signs visitors out or starts their day's count again. */
    marks: { ip: "googlong", work: "googlong", seal: "googlong-seal" },
    secrets: ["OPENROUTER_SEAL"],

    /* Free turns a day, for one visitor and for everybody. */
    limits: { address: 40, all: 200 },

    /* Free models are asked through a gateway of the site's own: { web: { projectId, apiKey }, catalog }. Without one, a visitor uses an
       AI account of their own (OpenRouter, or GitHub Copilot once `copilot.clientId` names an app). */
    gateway: null,
    copilot: { clientId: "" },
    web: { agent: "googlong-wikiware/1.0 (https://your-project-id.web.app)" },

    box: {
        // Nothing to fetch from Secret Manager: the sealing words come from this folder's .env. Without this line a deploy looks for them there and stops.
        secrets: [],
        about: `googlong is a personal search app. One search asks up to thirteen sources at once (web, video, podcasts, papers, books, film and more), \
measures or estimates how long each result takes to read, watch or hear, and lets the reader sort and filter by that time. A model grades each \
result against the question. It can also list every file of a web domain from the public web archives, keep the text, search it, and draw it as a map.
Anybody can search at this address without an account, over the sources that ask for no key: Wikipedia, papers, books, podcasts, videos, TV news, the \
Internet Archive and some small websites. Free AI grades what comes back. With search keys of one's own (the gear, "keys") it also asks Google, Exa, YouTube and films. \
A finished example is at /?example: essays of paulgraham.com by reading time, and a map of that whole site. The code is public, so anyone can run a copy.
The page is a middle part (.shellMain: the list of results, each a .result with its .title and .meta) with four panels around it that open, close \
and can be dragged: left (.shellPanelL: what this is, or past searches), top (.shellPanelT: the search row, .searchbar, and the slider for \
lengths, .rangerow), right (.shellPanelR: what several AIs found) and bottom (.shellPanelB: the map, .domainMap).`,
        look: "The colors are custom properties on :root, and on :root.dark in the dark theme: --bg, --fg, --muted (soft text), --line (borders), --surface, --field, --accent and --accent-fg. While dark is the look showing, <html> has the class dark and a value on :root alone has no effect: whatever color was asked for goes on :root.dark, a light one too, together with --fg, --muted, --line, --surface and --field that can be read with it. The name googlong is in .wordmark.",
        source: { repo: "wecankeepit/googlong", files: /^(README\.md$|web\/(src|index\.html)|functions\/src\/|functions-corpus\/src\/|functions-wikiware\/(index|wikiware\.settings)\.js$)/ },
    },
};
