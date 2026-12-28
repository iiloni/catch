import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '@/lib/auth';

const ada: Account = { user: { id: 'ada', name: 'Ada', email: 'ada@example.com' }, token: 'a' };
const bob: Account = { user: { id: 'bob', name: '', email: 'bob@example.com' }, token: 'b' };

const mocks = vi.hoisted(() => ({
  accounts: [] as Account[],
  switchAccount: vi.fn(),
  signOutAccount: vi.fn(),
  unsyncedChanges: vi.fn(),
  reorderAccounts: vi.fn(),
  blocked: vi.fn(() => false),
}));
vi.mock('@/lib/auth', () => ({
  getAccounts: () => mocks.accounts,
  getSignedInUser: () => mocks.accounts[0]?.user ?? null,
  reorderAccounts: mocks.reorderAccounts,
}));
vi.mock('@/lib/accounts', () => ({
  switchAccount: mocks.switchAccount,
  signOutAccount: mocks.signOutAccount,
  unsyncedChanges: mocks.unsyncedChanges,
  unsyncedWarning: (pending: number | null) => (pending === 0 ? null : `Unsynced: ${pending}`),
}));
vi.mock('@/lib/useUpdateReloadBlocked', () => ({ isUpdateReloadBlocked: mocks.blocked }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

import { AccountSwitcher } from './AccountSwitcher';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.accounts = [ada, bob];
  mocks.blocked.mockReturnValue(false);
  mocks.unsyncedChanges.mockResolvedValue(0);
  mocks.signOutAccount.mockResolvedValue(null);
});

const openList = () => fireEvent.click(screen.getByRole('button', { name: 'Account: Ada' }));

describe('AccountSwitcher', () => {
  it('lists the signed-in accounts and marks the one in use', () => {
    render(<AccountSwitcher />);
    openList();
    expect(screen.getByRole('button', { name: /^Ada\s*ada@example\.com$/ })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(screen.getByRole('button', { name: 'bob@example.com' })).not.toHaveAttribute(
      'aria-current',
    );
    expect(screen.getByRole('link', { name: 'Add account' })).toHaveAttribute('href', '/login');
  });

  it('switches to the account that is picked', () => {
    render(<AccountSwitcher />);
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'bob@example.com' }));
    expect(mocks.switchAccount).toHaveBeenCalledWith('bob');
  });

  it('does not switch away from an open note', () => {
    mocks.blocked.mockReturnValue(true);
    render(<AccountSwitcher />);
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'bob@example.com' }));
    expect(mocks.switchAccount).not.toHaveBeenCalled();
  });

  it('asks, then signs another account out and drops it from the list', async () => {
    mocks.signOutAccount.mockImplementation(async () => {
      mocks.accounts = [ada];
      return null;
    });
    render(<AccountSwitcher />);
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out bob@example.com' }));
    expect(await screen.findByRole('dialog', { name: 'Sign out bob@example.com?' })).toBeVisible();
    expect(mocks.signOutAccount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(mocks.signOutAccount).toHaveBeenCalledWith(bob, 0));
    openList();
    expect(screen.queryByRole('button', { name: 'bob@example.com' })).not.toBeInTheDocument();
  });

  it('keeps the account when signing out is cancelled', async () => {
    render(<AccountSwitcher />);
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out bob@example.com' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mocks.signOutAccount).not.toHaveBeenCalled();
  });

  it('warns about changes that have not synced', async () => {
    mocks.unsyncedChanges.mockResolvedValue(2);
    render(<AccountSwitcher />);
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out bob@example.com' }));
    expect(await screen.findByText('Unsynced: 2')).toBeInTheDocument();
    expect(mocks.signOutAccount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(mocks.signOutAccount).toHaveBeenCalledWith(bob, 2));
  });

  it('warns when it cannot tell whether changes have synced', async () => {
    mocks.unsyncedChanges.mockRejectedValue(new Error('Outbox unavailable'));
    render(<AccountSwitcher />);
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out bob@example.com' }));
    expect(await screen.findByText('Unsynced: null')).toBeInTheDocument();
    expect(mocks.signOutAccount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(mocks.signOutAccount).toHaveBeenCalledWith(bob, null));
  });

  it('asks again when there are more changes than it was told to delete', async () => {
    mocks.unsyncedChanges.mockResolvedValue(1);
    mocks.signOutAccount.mockResolvedValueOnce({ pending: 3 });
    render(<AccountSwitcher />);
    openList();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out bob@example.com' }));
    await screen.findByText('Unsynced: 1');
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('There are new changes. Unsynced: 3')).toBeVisible();
    expect(screen.getByRole('dialog', { name: 'Sign out bob@example.com?' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    openList();
    expect(screen.getByRole('button', { name: 'bob@example.com' })).toBeVisible();
    expect(mocks.signOutAccount).toHaveBeenCalledOnce();
  });

  it('moves an account with the arrow keys and saves the order', () => {
    mocks.reorderAccounts.mockImplementation((ids: string[]) => {
      mocks.accounts = ids.map((id) => (id === 'ada' ? ada : bob));
    });
    render(<AccountSwitcher />);
    openList();
    const items = () => screen.getAllByRole('listitem').map((item) => item.textContent);
    expect(items()).toEqual(['AAdaada@example.com', 'Bbob@example.com']);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move ada@example.com' }), {
      key: 'ArrowDown',
    });
    expect(mocks.reorderAccounts).toHaveBeenCalledWith(['bob', 'ada']);
    expect(items()).toEqual(['Bbob@example.com', 'AAdaada@example.com']);
    // Already last: nothing to save.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Move ada@example.com' }), {
      key: 'ArrowDown',
    });
    expect(mocks.reorderAccounts).toHaveBeenCalledTimes(1);
    expect(mocks.switchAccount).not.toHaveBeenCalled();
  });

  it('offers no reordering with one account', () => {
    mocks.accounts = [ada];
    render(<AccountSwitcher />);
    openList();
    expect(screen.queryByRole('button', { name: /^Move / })).not.toBeInTheDocument();
  });

  it('shows nothing when nobody is signed in', () => {
    mocks.accounts = [];
    const { container } = render(<AccountSwitcher />);
    expect(container).toBeEmptyDOMElement();
  });
});
