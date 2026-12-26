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
          placeholder="search…  (press / to focus)"
          aria-label="open the search box"
        />
      </div>
    </div>
  );
}

/**
 * The bottom panel on the ordinary search page. On a domain page (your-project-id.web.app/<domain>) it
 * holds the map of that domain's corpus (DomainMap.tsx); here there is no domain to map, and the
 * operator has parked this page's use of the panel, so it says what the panel is for and how to
 * get there. It stays closed by default.
 */
export function MapIntro() {
  return (
    <p className="muted mapIntro">
      This panel maps a domain's corpus. Open a domain's own page to see it: your-project-id.web.app/&lt;domain&gt;, for example{" "}
      <a href="/paulgraham.com">your-project-id.web.app/paulgraham.com</a>.
    </p>
  );
}
