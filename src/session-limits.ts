// How far one prompt to a launched session may run, set by the owner per launcher (Settings → Agents). The values
// are starting points for qualification, not constants: each has a range it must stay inside, and a file that
// can't be read falls back to the defaults, never to something wider.
//
// A prompt is one message handed to the session. Inside it the agent works in model turns: one model turn is one
// answer from the model, with the tool calls that answer asks for; the answer it gives after seeing their results
// is the next model turn. Three clocks bound a prompt:
//   - turnMs: time the agent itself may work. It stops while an approval card waits for the owner.
//   - approvalMs: how long one approval card may wait before the agent is told it was declined.
//   - windowMs: the whole prompt by the wall clock, waiting included. At its end the prompt is cancelled.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SessionDuration, SessionLimits } from "./api-types.ts";

export type { SessionLimits } from "./api-types.ts";

const MINUTE = 60_000;
export const DEFAULT_DURATION = Object.freeze({ sessionMs: MINUTE, windowMs: 30_000 });
export const DURATION_BOUNDS = { sessionMs: [MINUTE, 60 * MINUTE], windowMs: [30_000, 10 * MINUTE] } as const;

function checkDuration(raw: unknown): SessionDuration | string {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    Object.keys(raw).length !== 2 ||
    !Object.hasOwn(raw, "sessionMs") ||
    !Object.hasOwn(raw, "windowMs")
  )
    return "Give only the session and prompt durations.";
  const { sessionMs, windowMs } = raw as SessionDuration;
  for (const key of ["sessionMs", "windowMs"] as const) {
    const value = key === "sessionMs" ? sessionMs : windowMs;
    const [low, high] = DURATION_BOUNDS[key];
    if (!Number.isSafeInteger(value) || value % 1000 !== 0 || value < low || value > high)
      return `${key === "sessionMs" ? "Session" : "Prompt"} duration must be a whole number from ${low / 1000} to ${high / 1000} seconds.`;
  }
  if (windowMs > sessionMs) return "A prompt cannot last longer than the session.";
  return { sessionMs, windowMs };
}
export const DEFAULT_LIMITS: SessionLimits = { modelTurns: 6, turnMs: 10 * MINUTE, approvalMs: 10 * MINUTE, windowMs: 30 * MINUTE };
/** Lowest and highest value the owner may set, per limit. */
export const LIMIT_BOUNDS: { [K in keyof SessionLimits]: readonly [number, number] } = {
  modelTurns: [1, 20],
  turnMs: [MINUTE, 30 * MINUTE],
  approvalMs: [MINUTE, 30 * MINUTE],
  windowMs: [MINUTE, 120 * MINUTE],
};
const NAMES: { [K in keyof SessionLimits]: string } = {
  modelTurns: "Model turns",
  turnMs: "The working time",
  approvalMs: "The approval wait",
  windowMs: "The whole-prompt window",
};
const SCHEMA = "session-limits/1";

/** The limits in `raw`, or what is wrong with them, in words for the owner. Every limit must be given. */
export function checkLimits(raw: unknown): SessionLimits | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "Give all four limits.";
  const given = raw as Record<string, unknown>;
  const keys = Object.keys(LIMIT_BOUNDS) as (keyof SessionLimits)[];
  if (Object.keys(given).some((key) => !keys.includes(key as keyof SessionLimits))) return "Give only the four limits.";
  const limits = {} as SessionLimits;
  for (const key of keys) {
    const value = given[key];
    const [low, high] = LIMIT_BOUNDS[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < low || value > high || (key !== "modelTurns" && value % MINUTE !== 0)) {
      const unit = key === "modelTurns" ? (n: number) => String(n) : (n: number) => `${n / MINUTE} min`;
      return `${NAMES[key]} must be a whole number from ${unit(low)} to ${unit(high)}.`;
    }
    limits[key] = value;
  }
  if (limits.windowMs < limits.turnMs) return "The whole-prompt window can't be shorter than the working time.";
  return limits;
}

/** The owner's limits per launcher, kept in one file in the engine's data folder. */
export class LimitStore {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  private read(): Record<string, unknown> {
    try {
      if (!existsSync(this.file)) return {};
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      return raw?.schema === SCHEMA && typeof raw.launchers === "object" && raw.launchers !== null && !Array.isArray(raw.launchers) ? raw.launchers : {};
    } catch {
      return {};
    }
  }

  /** The limits for a launcher: the owner's, when they are stored and valid; otherwise the defaults. */
  get(id: string): SessionLimits {
    const all = this.read();
    const stored = Object.hasOwn(all, id) ? checkLimits(all[id]) : undefined;
    return stored && typeof stored !== "string" ? stored : { ...DEFAULT_LIMITS };
  }

  /** Stores the owner's limits for a launcher. Returns what is wrong with them, or undefined once they are kept. */
  set(id: string, raw: unknown): string | undefined {
    const limits = checkLimits(raw);
    if (typeof limits === "string") return limits;
    this.save(id, limits);
  }

  duration(id: string): SessionDuration {
    const all = this.read();
    const stored = Object.hasOwn(all, id) ? checkDuration(all[id]) : undefined;
    return stored && typeof stored !== "string" ? stored : { ...DEFAULT_DURATION };
  }

  setDuration(id: string, raw: unknown): string | undefined {
    const duration = checkDuration(raw);
    if (typeof duration === "string") return duration;
    this.save(id, duration);
  }

  private save(id: string, limits: SessionLimits | SessionDuration) {
    const launchers = { ...this.read(), [id]: limits };
    mkdirSync(dirname(this.file), { recursive: true });
    const next = `${this.file}.${process.pid}.tmp`;
    writeFileSync(next, JSON.stringify({ schema: SCHEMA, launchers }, null, 2));
    renameSync(next, this.file);
  }
}
