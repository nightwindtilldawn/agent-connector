/** "1 task", "3 tasks": a number with its noun, for nouns that take an s. */
export const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
