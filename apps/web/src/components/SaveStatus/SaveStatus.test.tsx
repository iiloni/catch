import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { updateSyncStatus } from '@/lib/syncStatus';
import { SaveStatus } from './SaveStatus';

const { shown, missing } = await vi.hoisted(async () => {
  const { createStore } = await import('@/lib/store');
  return {
    shown: createStore(false),
    missing: createStore<'nothing' | 'arriving' | 'unknown'>('nothing'),
  };
});
vi.mock('@/lib/catchUp', () => ({ catchUp: { useShown: shown.use, useMissing: missing.use } }));

// These checks cover status timing; browser tests cover the entrance, width and exit motion.
vi.mock('motion/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('motion/react')>()),
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
}));

afterEach(() => {
  act(() => {
    updateSyncStatus({
      offline: false,
      signedOut: false,
      pending: 0,
      incompatibility: null,
      blocked: null,
    });
    shown.set(false);
    missing.set('nothing');
  });
  vi.useRealTimers();
});

describe('SaveStatus', () => {
  it('says changes are kept locally while waiting for sign-in', () => {
    act(() => updateSyncStatus({ signedOut: true, pending: 1 }));
    render(<SaveStatus state="saving" />);
    expect(screen.getByText('Saved on this device')).toBeInTheDocument();
    expect(screen.queryByText('Syncing…')).not.toBeInTheDocument();
  });
  it('says changes are kept locally while an update is required', () => {
    act(() => updateSyncStatus({ incompatibility: 'client-too-old', pending: 1 }));
    render(<SaveStatus state="saving" />);
    expect(screen.getByText('Saved on this device')).toBeInTheDocument();
    expect(screen.queryByText('Syncing…')).not.toBeInTheDocument();
  });
  it('shows a save in progress', () => {
    render(<SaveStatus state="saving" />);
    expect(screen.getByText('Syncing…')).toBeInTheDocument();
  });

  it('says an offline save is kept on the device', () => {
    act(() => updateSyncStatus({ offline: true }));
    render(<SaveStatus state="saving" />);
    expect(screen.getByText('Saved on this device')).toBeInTheDocument();
    expect(screen.queryByText('Syncing…')).not.toBeInTheDocument();
  });

  it('stays quiet when opening a saved note', () => {
    render(<SaveStatus state="saved" />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('shows confirmation for two seconds after syncing', () => {
    vi.useFakeTimers();
    const { rerender } = render(<SaveStatus state="saving" />);
    rerender(<SaveStatus state="saved" />);
    expect(screen.getByText('Synced')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1999));
    expect(screen.getByText('Synced')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('keeps syncing until queued writes reach the server', () => {
    act(() => updateSyncStatus({ pending: 1 }));
    const { rerender } = render(<SaveStatus state="saving" />);
    rerender(<SaveStatus state="saved" />);
    expect(screen.getByText('Syncing…')).toBeInTheDocument();
    expect(screen.queryByText('Synced')).not.toBeInTheDocument();
    act(() => updateSyncStatus({ pending: 0 }));
    expect(screen.getByText('Synced')).toBeInTheDocument();
  });

  it('does not hide a new save when the previous confirmation expires', () => {
    vi.useFakeTimers();
    const { rerender } = render(<SaveStatus state="saving" />);
    rerender(<SaveStatus state="saved" />);
    act(() => vi.advanceTimersByTime(1000));
    rerender(<SaveStatus state="saving" />);
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByText('Syncing…')).toBeInTheDocument();
    rerender(<SaveStatus state="saved" />);
    act(() => vi.advanceTimersByTime(1999));
    expect(screen.getByText('Synced')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('keeps a save failure visible', () => {
    vi.useFakeTimers();
    const { rerender } = render(<SaveStatus state="saving" />);
    rerender(<SaveStatus state="error" />);
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(screen.queryByText('Synced')).not.toBeInTheDocument();
  });

  it('says that newer changes may arrive, and nothing once they have', () => {
    render(<SaveStatus state="saved" />);
    act(() => missing.set('arriving'));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    act(() => shown.set(true));
    expect(screen.getByText('Syncing…')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'off');
    act(() => missing.set('nothing'));
    act(() => shown.set(false));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('does not say Synced while newer changes are still arriving, mentioned or not', () => {
    vi.useFakeTimers();
    act(() => missing.set('arriving'));
    const { rerender } = render(<SaveStatus state="saving" />);
    rerender(<SaveStatus state="saved" />);
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.getByText('Syncing…')).toBeInTheDocument();
    act(() => shown.set(true));
    act(() => missing.set('nothing'));
    expect(screen.getByText('Syncing…')).toBeInTheDocument();
    act(() => shown.set(false));
    expect(screen.getByText('Synced')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('claims nothing once it has given up on a table', () => {
    act(() => missing.set('unknown'));
    const { rerender } = render(<SaveStatus state="saving" />);
    rerender(<SaveStatus state="saved" />);
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    // Nor of that save once the table is back.
    act(() => missing.set('arriving'));
    act(() => missing.set('nothing'));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('does not confirm a save long after it', () => {
    vi.useFakeTimers();
    act(() => updateSyncStatus({ offline: true }));
    act(() => missing.set('arriving'));
    const { rerender } = render(<SaveStatus state="saving" />);
    rerender(<SaveStatus state="saved" />);
    act(() => vi.advanceTimersByTime(10_000));
    act(() => updateSyncStatus({ offline: false }));
    act(() => missing.set('nothing'));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it.each([
    ['being offline', { offline: true }],
    ['being signed out', { signedOut: true }],
    ['an update', { incompatibility: 'client-too-old' as const }],
    ['a blocked change', { blocked: { id: 'write-1', label: 'Note', lost: '' } }],
  ])('gives way to %s', (_, status) => {
    act(() => shown.set(true));
    act(() => missing.set('arriving'));
    const { rerender } = render(<SaveStatus state="saved" />);
    act(() => updateSyncStatus(status));
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    act(() => updateSyncStatus({ pending: 1 }));
    expect(screen.getByText('Saved on this device')).toBeInTheDocument();
    rerender(<SaveStatus state="error" />);
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(screen.queryByText('Syncing…')).not.toBeInTheDocument();
  });
});
