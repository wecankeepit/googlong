import { Fragment } from "react";
import { blockTokens, type Inline } from "./markdownTokens";

/**
 * A site's answer, rendered safely. gemini and claude.ai copy their replies as markdown (contract
 * §5.2, `reply.from: "copy"`); chatgpt.com's is rendered text. Either way it is a model's output and
 * is treated as untrusted: the tokens (`markdownTokens.ts`) become React elements, and **no text is
 * ever passed through as HTML**. A tag in an answer shows as the characters it is made of; only an
 * http(s) address becomes a link.
 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      {blockTokens(text).map((b, i) => {
        if (b.t === "code") return <pre key={i} className="mdCode"><code>{b.v}</code></pre>;
        if (b.t === "h") return <p key={i} className="mdHead"><strong>{spans(b.v)}</strong></p>;
        if (b.t === "list") {
          const List = b.ordered ? "ol" : "ul";
          return <List key={i}>{b.items.map((it, j) => <li key={j}>{spans(it)}</li>)}</List>;
        }
        return <p key={i}>{b.lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{spans(l)}</Fragment>)}</p>;
      })}
    </div>
  );
}

function spans(xs: Inline[]) {
  return xs.map((x, k) => {
    switch (x.t) {
      case "code":
        return <code key={k}>{x.v}</code>;
      case "link":
        return <a key={k} href={x.href} target="_blank" rel="noopener noreferrer">{x.v}</a>;
      case "strong":
        return <strong key={k}>{x.v}</strong>;
      case "em":
        return <em key={k}>{x.v}</em>;
      default:
        return <Fragment key={k}>{x.v}</Fragment>;
    }
  });
}
