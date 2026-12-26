// Which theme the page shows: the owner's choice in Settings (data-theme on <html>), or Windows' own.
import { useSyncExternalStore } from "react";

const dark = () => {
  const chosen = document.documentElement.dataset.theme;
  return chosen ? chosen === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
};

function subscribe(tell: () => void) {
  const windows = window.matchMedia("(prefers-color-scheme: dark)");
  const page = new MutationObserver(tell);
  windows.addEventListener("change", tell);
  page.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  return () => {
    windows.removeEventListener("change", tell);
    page.disconnect();
  };
}

export const useDark = () => useSyncExternalStore(subscribe, dark, () => false);
