import { isIP } from 'node:net';

const WINDOW_MS = 60_000;

/**
 * Counts requests by key, each minute anew. Answers how many seconds to wait, or null to go on.
 * `maxKeys` bounds the memory it takes: a minute with more keys than that turns new ones away.
 */
export function rateLimit(maxRequests: number, maxKeys = 10_000) {
  let window = -1;
  const counts = new Map<string, number>();
  return (key: string, now = Date.now()) => {
    const current = Math.floor(now / WINDOW_MS);
    if (current !== window) {
      window = current;
      counts.clear();
    }
    const count = counts.get(key);
    if ((count ?? 0) >= maxRequests || (count === undefined && counts.size >= maxKeys))
      return Math.ceil(((window + 1) * WINDOW_MS - now) / 1000);
    counts.set(key, (count ?? 0) + 1);
    return null;
  };
}

/** What to count an address under. One IPv6 connection has a whole /64 to send from. */
export function addressKey(address: string | null) {
  if (!address) return 'unknown';
  if (isIP(address) !== 6) return address;
  const [head = '', tail] = address.split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(':') : [];
    while (groups.length + end.length < 8) groups.push('0');
    groups.push(...end);
  }
  return groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(':');
}
