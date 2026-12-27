// "A new version is ready": the page compares the build it runs with the one
// the engine serves now. A build is known by its files' hashed names under
// /assets/ (Vite gives each build new ones), read from the page's own tags and
// from a fresh copy of index.html. Only /assets/ counts, so a browser
// extension adding its own scripts never looks like an update. The page isn't
// reloaded on its own: the person chooses when, and their reply drafts go with it
// (ReplyBox's keepDraftsForReload). No JSX: tested with plain Node.
import { useEffect, useState } from "react";

/** How often to look, besides whenever the window comes back into view. */
const CHECK_MS = 60_000;

const ASSET = /^\/assets\//;

/** A build's files, as one comparable string: the /assets/ URLs of the page's scripts and stylesheets, sorted. */
export function buildOf(urls: Iterable<string | null | undefined>): string {
  return [...new Set([...urls].filter((u): u is string => !!u && ASSET.test(u)))].sort().join(" ");
}

/** The build an HTML page (as served) asks for. */
export function buildOfHtml(html: string): string {
  return buildOf([...html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]));
}

/** The build this page is running. */
export function runningBuild(doc: Document = document): string {
  return buildOf([...doc.querySelectorAll("script[src], link[href]")].map((e) => e.getAttribute("src") ?? e.getAttribute("href")));
}

/** Whether what's served differs from what runs; unknown (no hashed files on either side, as with Vite's dev server) is no. */
export function isNewBuild(running: string, served: string): boolean {
  return !!running && !!served && running !== served;
}

/** True once the engine serves a newer build than this page runs. Stops looking once it has. */
export function useNewVersion(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    const running = runningBuild();
    if (!running) return; // dev server: nothing to compare
    let stopped = false;
    let inFlight = false;
    const check = async () => {
      if (inFlight || stopped || document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const res = await fetch("/", { cache: "no-store" });
        if (res.ok && !stopped && isNewBuild(running, buildOfHtml(await res.text()))) setReady(true);
      } catch {
        // the engine is restarting or gone: look again later
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(check, CHECK_MS);
    const onShow = () => document.visibilityState === "visible" && check();
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("focus", onShow);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("focus", onShow);
    };
  }, [ready]);
  return ready;
}
