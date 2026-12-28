import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SyncStatus } from '@/lib/syncStatus';
import { SyncIndicator, showsSyncIndicator } from './SyncIndicator';

const mocks = vi.hoisted(() => ({
  discard: vi.fn(async () => 'discarded'),
  toast: vi.fn(),
  notice: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: Object.assign(mocks.notice, { error: mocks.toast }) }));
vi.mock('@/lib/discardBlocked', () => ({ discardBlocked: mocks.discard }));

const status = (changes: Partial<SyncStatus>): SyncStatus => ({
  pending: 0,
  offline: false,
  signedOut: false,
  sharedTab: false,
  incompatibility: null,
  blocked: null,
  ...changes,
});

const blocked = { id: 'write-1', label: 'Note “Milk”', lost: 'All of it is deleted.' };

describe('showsSyncIndicator', () => {
  it('shows only while changes cannot reach the server', () => {
    expect(showsSyncIndicator(status({ pending: 3 }))).toBe(false);
    expect(showsSyncIndicator(status({ offline: true }))).toBe(true);
    expect(showsSyncIndicator(status({ signedOut: true }))).toBe(true);
    expect(showsSyncIndicator(status({ incompatibility: 'client-too-old' }))).toBe(true);
    expect(showsSyncIndicator(status({ blocked }))).toBe(true);
  });
});

describe('SyncIndicator', () => {
  it.each(['client-too-old', 'server-too-old'] as const)(
    'explains %s and links to recovery',
    (incompatibility) => {
      render(<SyncIndicator status={status({ incompatibility, pending: 2 })} />);
      fireEvent.click(screen.getByRole('button', { name: /update required, 2 changes waiting/ }));
      expect(screen.getByText(/local notes and queued changes are kept/)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'View updates' })).toHaveAttribute(
        'href',
        '/settings/update',
      );
    },
  );
  it('counts the changes waiting offline', () => {
    render(<SyncIndicator status={status({ offline: true, pending: 2 })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Offline, 2 changes waiting' }));
    expect(screen.getByText(/2 changes saved on this device will sync/)).toBeInTheDocument();
  });

  it('asks to sign in again when the server turned the session down', () => {
    render(<SyncIndicator status={status({ signedOut: true, pending: 1 })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Signed out, 1 change waiting' }));
    expect(screen.getByText(/Sign in again to sync 1 change/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('explains that another tab holds the outbox', () => {
    render(<SyncIndicator status={status({ offline: true, sharedTab: true })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Offline' }));
    expect(screen.getByText(/only that tab can save changes offline/)).toBeInTheDocument();
  });

  it('says which change is blocked, and discards it only once confirmed', async () => {
    render(<SyncIndicator status={status({ blocked, pending: 3 })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Blocked, 3 changes waiting' }));
    const details = screen.getByRole('dialog', { name: 'Blocked change' });
    expect(details).toHaveTextContent('Note “Milk”');
    expect(details).toHaveTextContent('It is kept on this device and tried again');
    fireEvent.click(screen.getByRole('button', { name: 'Discard change…' }));
    expect(details).toHaveTextContent('All of it is deleted. It cannot be brought back.');
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard change…' }));
    expect(mocks.discard).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await vi.waitFor(() => expect(mocks.discard).toHaveBeenCalledExactlyOnceWith('write-1'));
    expect(mocks.notice).not.toHaveBeenCalled();
  });

  it('says so when the change got through first, also once nothing is blocked any more', async () => {
    const answered = Promise.withResolvers<string>();
    mocks.discard.mockReturnValueOnce(answered.promise);
    const { rerender } = render(<SyncIndicator status={status({ blocked, pending: 1 })} />);
    fireEvent.click(screen.getByRole('button', { name: /Blocked/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard change…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    rerender(<SyncIndicator status={status({})} />);
    answered.resolve('saved');
    await vi.waitFor(() =>
      expect(mocks.notice).toHaveBeenCalledExactlyOnceWith('The change was saved', {
        description: 'It got through before it was discarded.',
      }),
    );
  });

  it('says so when the change could not be discarded', async () => {
    mocks.discard.mockRejectedValueOnce(new Error('No database'));
    render(<SyncIndicator status={status({ blocked, pending: 1 })} />);
    fireEvent.click(screen.getByRole('button', { name: /Blocked/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard change…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalledOnce());
    expect(mocks.toast.mock.calls[0]?.[0]).toBe('The change could not be discarded');
    expect(screen.getByRole('button', { name: 'Discard' })).toBeEnabled();
  });

  it('asks again for the next blocked change', () => {
    const { rerender } = render(<SyncIndicator status={status({ blocked, pending: 2 })} />);
    fireEvent.click(screen.getByRole('button', { name: /Blocked/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard change…' }));
    rerender(
      <SyncIndicator status={status({ blocked: { ...blocked, id: 'write-2' }, pending: 1 })} />,
    );
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Discard change…' })).toBeInTheDocument();
  });

  it('gives being offline first, which is why nothing is sent then', () => {
    render(<SyncIndicator status={status({ blocked, offline: true, pending: 1 })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Offline, 1 change waiting' }));
    expect(screen.queryByRole('button', { name: 'Discard change…' })).toBeNull();
  });
});
