import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../env';
import { createThumbnail, deleteFiles, filePath, fileResponse } from './files';

// The server image has FFmpeg (see the Dockerfile). A machine without it leaves the poster
// to the run inside the stack: `./scripts/dev.sh test --integration`, which CI does too.
const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!ffmpeg)('video thumbnails', () => {
  const originalDirectory = env.ATTACHMENTS_DIR;
  beforeEach(async () => {
    env.ATTACHMENTS_DIR = await mkdtemp(join(tmpdir(), 'catch-thumbnails-'));
  });
  afterEach(async () => {
    await rm(env.ATTACHMENTS_DIR, { recursive: true, force: true });
    env.ATTACHMENTS_DIR = originalDirectory;
  });

  // Generation and repair each allow FFmpeg up to ten seconds.
  it.each(['video.mp4', 'video-cineform.avi'])(
    'generates and repairs a poster for %s without changing the original',
    async (fixture) => {
      const id = randomUUID();
      const video = await readFile(new URL(`../../../../e2e/fixtures/${fixture}`, import.meta.url));
      await writeFile(filePath(id), video);
      await Promise.all([createThumbnail(id, 'video'), createThumbnail(id, 'video')]);
      expect(await sharp(filePath(id, true)).metadata()).toMatchObject({
        format: 'webp',
        width: 320,
        height: 180,
      });
      await rm(filePath(id, true));
      await createThumbnail(id, 'video');
      const response = await fileResponse(id, true, 'video/mp4', 'clip.mp4');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/webp');
      await response.arrayBuffer();
      expect(await readFile(filePath(id))).toEqual(video);
      expect((await readdir(env.ATTACHMENTS_DIR)).sort()).toEqual([id, `${id}.webp`].sort());
      await deleteFiles([id]);
      expect(await readdir(env.ATTACHMENTS_DIR)).toEqual([]);
    },
    30_000,
  );

  it('leaves unsupported videos downloadable without a partial poster', async () => {
    const id = randomUUID();
    await writeFile(filePath(id), 'invalid video');
    await createThumbnail(id, 'video');
    expect((await fileResponse(id, true, 'video/mp4', 'clip.mp4')).status).toBe(404);
    const response = await fileResponse(id, false, 'video/mp4', 'clip.mp4');
    expect(await response.text()).toBe('invalid video');
    expect(await readdir(env.ATTACHMENTS_DIR)).toEqual([id]);
  });
});
