/** Reserve card/title/status space, then budget navigation hints inside the list. */
export function selectWindow(length: number, index: number, rows: number): { winStart: number; count: number; hints: boolean } {
  if (!length) return { winStart: 0, count: 0, hints: false };
  const budget = Math.max(1, rows - 8);
  const hints = budget >= 4;
  const count = Math.min(length, Math.max(1, budget - (hints ? 3 : 0)));
  const selected = Math.max(0, Math.min(length - 1, index));
  return { winStart: Math.max(0, Math.min(selected - count + 1, length - count)), count, hints };
}
