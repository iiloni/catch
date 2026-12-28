import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { updateSyncStatus } from '@/lib/syncStatus';
import { SyncingPill } from './SyncingPill';

const { shown } = await vi.hoisted(async () => {
  const { createStore } = await import('@/lib/store');
  return { shown: createStore(false) };
});
vi.mock('@/lib/accounts', () => ({ signInAgain: vi.fn() }));
vi.mock('@/lib/catchUp', () => ({ catchUp: { useShown: shown.use } }));
vi.mock('motion/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('motion/react')>()),
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
}));

const quiet = {
  pending: 0,
  offline: false,
  signedOut: false,
  incompatibility: null,
  blocked: null,
};
beforeEach(() => shown.set(true));
afterEach(() => act(() => updateSyncStatus(quiet)));

// First: the announcement is made once per page load.
it('is announced politely, and only the first time', () => {
  const { container } = render(<SyncingPill noteOpen={false} />);
  const region = container.querySelector('[aria-live="polite"]');
  expect(region).toHaveTextContent('Syncing. Newer changes may still arrive.');
  act(() => shown.set(false));
  expect(region).toBeEmptyDOMElement();
  act(() => shown.set(true));
  expect(screen.getByText('Syncing…')).toBeInTheDocument();
  expect(region).toBeEmptyDOMElement();
});

it.each([
  ['being offline', { offline: true }],
  ['being signed out', { signedOut: true }],
  ['an update', { incompatibility: 'client-too-old' as const }],
  ['a blocked change', { blocked: { id: 'write-1', label: 'Note', lost: '' }, pending: 1 }],
])('gives way to %s', (_, status) => {
  render(<SyncingPill noteOpen={false} />);
  act(() => updateSyncStatus(status));
  expect(screen.queryByText('Syncing…')).toBeNull();
  act(() => updateSyncStatus(quiet));
  expect(screen.getByText('Syncing…')).toBeInTheDocument();
});

it('stays for a save of this device, and leaves an open note to its own pill', () => {
  const { rerender } = render(<SyncingPill noteOpen={false} />);
  act(() => updateSyncStatus({ pending: 1 }));
  expect(screen.getByText('Syncing…')).toBeInTheDocument();
  rerender(<SyncingPill noteOpen />);
  expect(screen.queryByText('Syncing…')).toBeNull();
});
