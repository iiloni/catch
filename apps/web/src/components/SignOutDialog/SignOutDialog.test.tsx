import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ toast: vi.fn(), signOut: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: mocks.toast } }));
vi.mock('@/lib/accounts', () => ({
  unsyncedWarning: (pending: number | null) => (pending === 0 ? null : `Unsynced: ${pending}.`),
}));

import { SignOutDialog, type SignOutQuestion } from './SignOutDialog';

function Asking({ pending, again }: Pick<SignOutQuestion, 'pending' | 'again'>) {
  const [question, setQuestion] = useState<SignOutQuestion | null>({
    title: 'Sign out?',
    pending,
    again,
    signOut: mocks.signOut,
  });
  return <SignOutDialog question={question} onAsk={setQuestion} />;
}
const button = (name: string) => screen.getByRole('button', { name });
const text = () => screen.getByRole('dialog').querySelector('p')?.textContent;
/** Presses the button, and has the sign-out come to `result`. */
async function signOut(result: { pending: number | null } | null) {
  mocks.signOut.mockResolvedValueOnce(result);
  await act(async () => fireEvent.click(button('Sign out')));
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  mocks.toast.mockReset();
  mocks.signOut.mockReset();
});
afterEach(() => vi.useRealTimers());

it('passes on how many changes its user agreed to lose, and closes once that is done', async () => {
  render(<Asking pending={2} />);
  expect(text()).toBe('Unsynced: 2.');
  await signOut(null);
  expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith(2);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('stays open while the account leaves, and takes no other answer', async () => {
  render(<Asking pending={2} />);
  mocks.signOut.mockReturnValue(new Promise(() => {}));
  fireEvent.click(button('Sign out'));
  expect(button('Signing out…')).toBeDisabled();
  expect(button('Cancel')).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(screen.getByRole('dialog')).toBeVisible();
});

it('asks again about as many as there are by then', async () => {
  render(<Asking pending={0} />);
  expect(text()).toMatch(/^This removes the local notes/);
  await signOut({ pending: 1 });
  expect(text()).toBe('There are new changes. Unsynced: 1.');
  expect(button('Cancel')).toHaveFocus();
  // The second click of a double click.
  expect(button('Sign out')).toBeDisabled();
  await pass(500);
  await signOut({ pending: 3 });
  expect(text()).toBe('There are new changes. Unsynced: 3.');
  expect(button('Sign out')).toBeDisabled();
  await pass(500);
  await signOut(null);
  expect(mocks.signOut.mock.calls).toEqual([[0], [1], [3]]);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('says that it does not know rather than that there are more', async () => {
  render(<Asking pending={1} />);
  await signOut({ pending: null });
  expect(text()).toBe('Unsynced: null.');
  await pass(500);
  await signOut(null);
  expect(mocks.signOut).toHaveBeenLastCalledWith(null);
});

it('signs nobody out when it is cancelled', () => {
  render(<Asking pending={3} again />);
  fireEvent.click(button('Cancel'));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(mocks.signOut).not.toHaveBeenCalled();
});

it('can be tried again when signing out fails', async () => {
  render(<Asking pending={1} />);
  mocks.signOut.mockRejectedValueOnce(new Error('No session client'));
  await act(async () => fireEvent.click(button('Sign out')));
  expect(mocks.toast).toHaveBeenCalledOnce();
  expect(button('Sign out')).toBeEnabled();
});
