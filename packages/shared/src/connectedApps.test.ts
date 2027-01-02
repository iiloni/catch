import { describe, expect, it } from 'vitest';
import { connectedAppNameSchema } from './connectedApps';

describe('the name of a connected app', () => {
  it.each(['Claude', 'Work 👩\u200d💻', 'می\u200cخواهم', '  ChatGPT at home '])(
    'can be %s',
    (name) => {
      expect(connectedAppNameSchema.parse(name)).toBe(name.trim());
    },
  );

  it.each([
    ['nothing', '  '],
    ['nothing to see', '\u200d\u200c'],
    ['two lines', 'Claude\nby somebody else'],
    ['a change of direction', 'Claude \u202egnp.exe'],
    ['an invisible space', 'Clau\u200bde'],
  ])('cannot be %s', (_what, name) => {
    expect(connectedAppNameSchema.safeParse(name).success).toBe(false);
  });
});
