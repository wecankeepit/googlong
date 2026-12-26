import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * One malformed result must never blank the page. A render error inside a card is caught here,
 * the card degrades to a plain link, and the rest of the list is unaffected — which is what
 * should have happened when a null citation count threw during render and React unmounted the
 * whole app to an empty root.
 */
export default class ResultBoundary extends Component<
  { url: string; title: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("result card failed to render", this.props.url, error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <li className="result">
        <a href={this.props.url} target="_blank" rel="noopener noreferrer" className="title">
          {this.props.title || this.props.url}
        </a>
        <div className="meta">
          <span className="unmeasured">this result could not be displayed</span>
        </div>
      </li>
    );
  }
}
