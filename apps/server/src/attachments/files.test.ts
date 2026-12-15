import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../env';
import { createThumbnail, filePath, parseRange } from './files';

describe('media thumbnails', () => {
  const originalDirectory = env.ATTACHMENTS_DIR;
  beforeEach(async () => {
    env.ATTACHMENTS_DIR = await mkdtemp(join(tmpdir(), 'catch-thumbnails-'));
  });
  afterEach(async () => {
    await rm(env.ATTACHMENTS_DIR, { recursive: true, force: true });
    env.ATTACHMENTS_DIR = originalDirectory;
  });

  it.each(['jpeg', 'png', 'webp', 'gif', 'tiff', 'avif', 'svg'] as const)(
    'creates a WebP preview from %s without changing the original',
    async (format) => {
      const id = randomUUID();
      const image =
        format === 'svg'
          ? Buffer.from(
              '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="red"/></svg>',
            )
          : await sharp({
              create: { width: 120, height: 80, channels: 3, background: 'red' },
            })
              .toFormat(format)
              .toBuffer();
      await writeFile(filePath(id), image);
      await createThumbnail(id, 'image');
      expect(await sharp(filePath(id, true)).metadata()).toMatchObject({
        format: 'webp',
        width: 120,
        height: 80,
      });
      expect(await readFile(filePath(id))).toEqual(image);
    },
  );
});

describe('media ranges', () => {
  it('supports bounded, open and suffix ranges', () => {
    expect(parseRange('bytes=2-5', 10)).toEqual({ start: 2, end: 5 });
    expect(parseRange('bytes=2-', 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange('bytes=2-99', 10)).toEqual({ start: 2, end: 9 });
  });
  it('rejects malformed, multiple and out-of-bounds ranges', () => {
    for (const value of [
      'bytes=-',
      'bytes=-0',
      'bytes=3-1',
      'bytes=10-',
      'bytes=0-2,3-5',
      'bytes=NaN-',
      'bytes=99999999999999999-',
    ])
      expect(parseRange(value, 10)).toBeNull();
    expect(parseRange('bytes=0-', 0)).toBeNull();
  });
});
