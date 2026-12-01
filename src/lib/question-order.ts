import { createHash } from "node:crypto";

/**
 * Question order of one attempt in a quiz with shuffled question numbers. Each question gets a pseudo-random rank from the
 * seed (the attempt id) and its own id, so every attempt has a different order, while one attempt keeps the same order on
 * reload and on its result page, even when a question is added to or taken out of the quiz meanwhile.
 */
export function shuffleFor<T>(rows: T[], seed: string, idOf: (row: T) => string): T[] {
  const rank = new Map(rows.map((r) => [r, createHash("sha256").update(`${seed}:${idOf(r)}`).digest("hex")]));
  return [...rows].sort((a, b) => (rank.get(a)! < rank.get(b)! ? -1 : 1));
}
