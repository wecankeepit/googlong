import { useCallback, useEffect, useState } from "react";

export type Theme = "light" | "dark";

const KEY = "theme";

/**
 * The reader's theme: their choice when they made one, the system's otherwise (bloomwinnow's
 * `useTheme`). Applied as `.dark` on `<html>`; `index.css` keys every dark value to that class.
 * `applyInitialTheme` runs before the first render so the page never flashes the other theme.
 */
export function initialTheme(): Theme {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    /* private mode or blocked storage: the system's preference decides */
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyInitialTheme() {
  document.documentElement.classList.toggle("dark", initialTheme() === "dark");
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);
  // **Only a choice is remembered.** bloomwinnow writes the theme on every change, first render
  // included — which stores the system's preference as if the reader had chosen it, so a reader
  // who later switches their system to dark keeps a light page. Here the toggle is the one writer.
  const toggleTheme = useCallback(() => {
    setTheme((t) => {
      const next = t === "dark" ? "light" : "dark";
      try {
        localStorage.setItem(KEY, next);
      } catch {
        /* a choice that cannot be remembered still applies to this page */
      }
      return next;
    });
  }, []);
  return { theme, toggleTheme };
}
