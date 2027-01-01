import { SEARCH_HINT } from "./searchHint";

/**
 * The small pieces the four-panel shell needed that googlong did not have: the wordmark, main's
 * empty state, and the bottom panel's line on the ordinary page. Patterned on bloomwinnow's Tagline
 * and Simulacrum; presentation only — nothing here searches, stores or sends anything.
 */

/** "googlong" in Special Elite, the typewriter face bloomwinnow sets its wordmark in. */
export function Wordmark({ size = "small" }: { size?: "small" | "large" }) {
  return <span className={`wordmark ${size}`}>googlong</span>;
}

/**
 * Main before any search: the wordmark, and a box that looks like the search box but is only a
 * way in. The first click, focus or keystroke opens the top panel and moves to the real box,
 * carrying the keystroke with it — bloomwinnow's simulacrum, pointed at T instead of B.
 */
export function EmptyState({ onStart }: { onStart: (text: string) => void }) {
  return (
    <div className="emptyState">
      <Wordmark size="large" />
      <p className="muted">search for things worth reading</p>
      <div className="simulacrum">
        <input
          type="search"
          value=""
          onChange={(e) => onStart(e.target.value)}
          onPointerDown={(e) => {
            e.preventDefault();
            onStart("");
          }}
          onFocus={() => onStart("")}
          placeholder={SEARCH_HINT}
          aria-label="open the search box"
        />
      </div>
    </div>
  );
}

/** Searches a newcomer can start with one press: a subject each of the free sources knows something about. */
const FIRST_SEARCHES = ["history of the semicolon", "apollo guidance computer", "how vaccines are made"];

export function Welcome({ signedIn, onSignIn, onKeys, onTry }: { signedIn: boolean; onSignIn: () => void; onKeys: () => void; onTry: (words: string) => void }) {
  return (
    <div className="welcome exampleAbout">
      <p className="exampleTry">
        Try{" "}
        {FIRST_SEARCHES.map((w) => (
          <button key={w} type="button" className="small" onClick={() => onTry(w)}>
            {w}
          </button>
        ))}
      </p>
      <p>Almost every result says how long it takes to read, watch or hear. You set how much time you have.</p>
      <p className="muted" data-story="sources">
        Without {signedIn ? "keys of your own" : "an account"}, a search asks Wikipedia, papers (Crossref), books (Open Library), podcasts (Apple), videos (PeerTube), the Internet Archive, TV
        news, and small websites when Marginalia's free key has room. Free AI then grades the results. It gets your search words too, so search for nothing private.
      </p>
      <p className="muted">
        For Google's results, YouTube and films, add keys of your own for services such as Serper or Exa. They stay in your browser.
        {!signedIn && " Signing in gives you more searches a day and keeps your list of them on every device."}
      </p>
      <p className="welcomeWays">
        <button type="button" className="small" onClick={onKeys}>
          Add your keys
        </button>
        {!signedIn && (
          <button type="button" className="small" onClick={onSignIn}>
            Sign in with Google
          </button>
        )}
        {!signedIn && <a href="/?example">See a finished example: 132 essays by reading time</a>}
      </p>
    </div>
  );
}

/**
 * The bottom panel on the ordinary search page. On a domain page (your-project-id.web.app/<domain>) it
 * holds the map of that domain's corpus (DomainMap.tsx); here there is no domain to map, and the
 * operator has parked this page's use of the panel, so it says what the panel is for and how to
 * get there. It stays closed by default.
 */
export function MapIntro({ example }: { example: boolean }) {
  if (example)
    return (
      <p className="muted mapIntro">
        This panel maps a whole website, for the owner of a copy of googlong. <a href="/?example">See the map of paulgraham.com</a>.
      </p>
    );
  return (
    <p className="muted mapIntro">
      This panel maps a domain's corpus. Open a domain's own page to see it: your-project-id.web.app/&lt;domain&gt;, for example{" "}
      <a href="/paulgraham.com">your-project-id.web.app/paulgraham.com</a>.
    </p>
  );
}
