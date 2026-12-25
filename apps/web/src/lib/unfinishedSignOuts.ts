import { z } from 'zod';

/** The accounts that signed out while some of their data could not be deleted (`finishSignOuts`). */
const KEY = 'catch-unfinished-sign-outs';

export function unfinishedSignOuts(): string[] {
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(localStorage.getItem(KEY) ?? ''));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export function rememberUnfinished(userId: string) {
  localStorage.setItem(KEY, JSON.stringify([...new Set([...unfinishedSignOuts(), userId])]));
}

export function forgetUnfinished(userId: string) {
  const left = unfinishedSignOuts().filter((id) => id !== userId);
  if (left.length > 0) localStorage.setItem(KEY, JSON.stringify(left));
  else localStorage.removeItem(KEY);
}
