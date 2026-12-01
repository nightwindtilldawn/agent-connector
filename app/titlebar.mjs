// The workbench window's title bar: hidden, with Windows' own minimize,
// maximize and close drawn over the page's top bar (Window Controls Overlay),
// so the top bar is the title bar. The page tells the app which theme it shows
// (light or dark, its System choice already resolved), and the controls take
// the top bar's colours from this table: the page never sends colours. The
// last theme is kept beside the app's browser data, so the window opens in it
// with no flash of the other.

/**
 * The title bar's one layout value: the height of Windows' controls. The page
 * reads it back from the browser (env(titlebar-area-height)) and makes the top
 * bar one pixel taller, so its divider runs under the controls too: a 48px bar.
 */
export const OVERLAY_HEIGHT = 47;

/** The top bar's surface and text (web/src/styles.css: --panel, --text), and the page's background (--bg) for before it paints. */
export const THEMES = {
  light: { overlay: "#ffffff", symbol: "#1d1d1b", background: "#f6f6f4" },
  dark: { overlay: "#1e1e1d", symbol: "#e8e8e4", background: "#161615" },
};

/** "light" or "dark", or null for anything else. */
export const themeName = (value) => (value === "light" || value === "dark" ? value : null);

/** The theme saved in `text` (the file's contents), else `fallback`. */
export function savedTheme(text, fallback) {
  try {
    return themeName(JSON.parse(text)?.theme) ?? fallback;
  } catch {
    return fallback;
  }
}

/** BrowserWindow options for a theme. */
export function titleBarOptions(theme) {
  const t = THEMES[theme] ?? THEMES.light;
  return {
    titleBarStyle: "hidden",
    titleBarOverlay: { color: t.overlay, symbolColor: t.symbol, height: OVERLAY_HEIGHT },
    backgroundColor: t.background,
  };
}
