// Light / dark theme. Each person picks it from the menu under their name in
// the sidebar; the choice is kept in this browser (localStorage), like the
// sidebar's collapsed state — a pure display preference, no reason to
// round-trip it through the backend.
//
// "system" follows the computer's own light/dark setting. Nothing chosen
// yet means light, so nobody's portal changes look until they pick.
//
// The dark palette is the `.dark` block in src/styles.css; this file only
// puts the `dark` class on <html>. THEME_INIT_SCRIPT does that before the
// page is drawn (see __root.tsx) so a dark-theme user never sees a white
// flash on load.
import { useCallback, useEffect, useSyncExternalStore } from "react";

export type ThemeChoice = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "kpisavvy:theme";
const CHANGE_EVENT = "kpisavvy:theme-change";
const DARK_QUERY = "(prefers-color-scheme: dark)";

export function parseThemeChoice(value: string | null | undefined): ThemeChoice {
  return value === "dark" || value === "system" ? value : "light";
}

export function resolveTheme(choice: ThemeChoice, systemDark: boolean): ResolvedTheme {
  if (choice === "system") return systemDark ? "dark" : "light";
  return choice;
}

// Same rules as parseThemeChoice + resolveTheme, inlined: it runs before
// any bundle has loaded.
export const THEME_INIT_SCRIPT = `(function(){try{var c=localStorage.getItem(${JSON.stringify(
  THEME_STORAGE_KEY,
)});var d=c==="dark"||(c==="system"&&window.matchMedia(${JSON.stringify(
  DARK_QUERY,
)}).matches);var e=document.documentElement;if(d)e.classList.add("dark");e.style.colorScheme=d?"dark":"light";}catch(_){}})();`;

function readChoice(): ThemeChoice {
  try {
    return parseThemeChoice(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "light";
  }
}

function readSystemDark(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(DARK_QUERY).matches;
}

function subscribe(onChange: () => void): () => void {
  const media = typeof window.matchMedia === "function" ? window.matchMedia(DARK_QUERY) : null;
  window.addEventListener(CHANGE_EVENT, onChange);
  // Another tab changed it.
  window.addEventListener("storage", onChange);
  media?.addEventListener("change", onChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onChange);
    media?.removeEventListener("change", onChange);
  };
}

function applyTheme(theme: ResolvedTheme) {
  const el = document.documentElement;
  el.classList.toggle("dark", theme === "dark");
  el.style.colorScheme = theme;
}

export function useTheme() {
  // The server always renders light; the browser takes over on hydration.
  const theme = useSyncExternalStore(subscribe, readChoice, () => "light" as const);
  const systemDark = useSyncExternalStore(subscribe, readSystemDark, () => false);
  const resolvedTheme = resolveTheme(theme, systemDark);

  useEffect(() => applyTheme(resolvedTheme), [resolvedTheme]);

  const setTheme = useCallback((next: ThemeChoice) => {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Storage blocked (private mode): still switch for this page.
    }
    applyTheme(resolveTheme(next, readSystemDark()));
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }, []);

  return { theme, resolvedTheme, setTheme };
}
