import type { Preferences } from "./Account";

// Defaults apply only until the first explicit selection. [] is intentional.
export const defaults = [
  "EUR/USD",
  "USD/CNY",
  "USD/JPY",
  "GBP/USD",
  "yield:cn:10",
  "yield:us:10",
  "credit:AA:3",
];
export const watchKeys = (prefs: Preferences) => prefs.watchlist ?? defaults;
export function toggleKey(prefs: Preferences, key: string) {
  const current = watchKeys(prefs);
  return {
    watchlist: current.includes(key)
      ? current.filter((v) => v !== key)
      : [...current, key],
  };
}
export function moveKey(keys: string[], from: number, to: number) {
  if (from < 0 || to < 0 || from >= keys.length || to >= keys.length)
    return keys;
  const result = keys.slice();
  result.splice(to, 0, ...result.splice(from, 1));
  return result;
}
