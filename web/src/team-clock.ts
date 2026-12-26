// The one clock of the Team room's ages ("18s ago", "queued 4m"). It ticks once a second, only while something that
// shows an age is on the page, and draws only those parts again. It reads nothing: an age is worked out here from a
// time that the page already has, so watching one costs no request.
import { useSyncExternalStore } from "react";

const heard = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let at = 0;
const second = () => Math.floor(Date.now() / 1000) * 1000;

function subscribe(tell: () => void): () => void {
  heard.add(tell);
  timer ??= setInterval(() => {
    at = second();
    for (const each of heard) each();
  }, 1000);
  return () => {
    heard.delete(tell);
    if (heard.size) return;
    clearInterval(timer);
    timer = undefined;
  };
}
/** While nobody listens the clock stands still, so it is read anew. Between two ticks it is always the same. */
const read = (): number => {
  if (!timer) at = second();
  return at;
};

/** Now, to the second. `fixed`: the time that made-up data says it is. */
export function useNow(fixed?: number): number {
  const now = useSyncExternalStore(subscribe, read, read);
  return fixed ?? now;
}
