import { expect, it } from 'vitest';
import { addressKey, rateLimit } from './rateLimit';

it('turns a key away after so many in a minute, and says how long to wait', () => {
  const limit = rateLimit(2);
  expect([limit('a', 30_000), limit('a', 30_000), limit('a', 30_000)]).toEqual([null, null, 30]);
  expect(limit('b', 30_000)).toBeNull();
  expect(limit('a', 60_000)).toBeNull();
});

it('keeps no more keys than it may', () => {
  const limit = rateLimit(5, 2);
  expect([limit('a', 0), limit('b', 0), limit('c', 0), limit('a', 0)]).toEqual([
    null,
    null,
    60,
    null,
  ]);
});

it('counts the addresses of one IPv6 connection as one', () => {
  expect(addressKey('2001:db8:1:2:aaaa::1')).toBe(addressKey('2001:0db8:1:2:b:c:d:e'));
  expect(addressKey('2001:db8:1:2::1')).not.toBe(addressKey('2001:db8:1:3::1'));
  expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0');
  expect(addressKey('::1')).toBe('0:0:0:0');
  expect(addressKey('192.0.2.1')).toBe('192.0.2.1');
  expect(addressKey(null)).toBe('unknown');
});
