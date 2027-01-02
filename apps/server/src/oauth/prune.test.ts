import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isRestoring } from '../backups/service';
import { db } from '../db/client';
import { startPruning } from './prune';

vi.mock('../backups/service', () => ({ isRestoring: vi.fn(() => false) }));
vi.mock('../db/client', () => ({ db: { delete: vi.fn() } }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(db.delete).mockImplementation(() => {
    throw new Error('a secret');
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const MINUTES = 60_000;

it('leaves the tables alone while a restore replaces them, and once the server stops', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const stop = startPruning();
  vi.mocked(isRestoring).mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(30 * MINUTES);
  expect(db.delete).not.toHaveBeenCalled();

  vi.mocked(isRestoring).mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(10 * MINUTES);
  expect(db.delete).toHaveBeenCalledOnce();
  expect(JSON.stringify(log.mock.calls)).not.toContain('a secret');

  stop();
  await vi.advanceTimersByTimeAsync(30 * MINUTES);
  expect(db.delete).toHaveBeenCalledOnce();
});
