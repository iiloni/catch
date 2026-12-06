import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GallerySwitcher, switcherItemAt } from './GallerySwitcher';

afterEach(() => vi.restoreAllMocks());

type Box = { left: number; right: number; top: number; bottom: number };

/**
 * Lays the card out as a phone would with the vault's toggle: Reminders and the vault centered
 * on top, the Gallery, Archive and Trash below. The card spans x 0..300, y 100..240.
 */
const TWO_ROWS = {
  card: { left: 0, right: 300, top: 100, bottom: 240 },
  boxes: {
    '/reminders': { left: 50, right: 150, top: 100, bottom: 164 },
    vault: { left: 150, right: 250, top: 100, bottom: 164 },
    '/': { left: 0, right: 100, top: 170, bottom: 234 },
    '/archive': { left: 100, right: 200, top: 170, bottom: 234 },
    '/trash': { left: 200, right: 300, top: 170, bottom: 234 },
  },
};

/** Without the toggle: the four pages in one row. The card spans x 0..320, y 170..240. */
const ONE_ROW = {
  card: { left: 0, right: 320, top: 170, bottom: 240 },
  boxes: {
    '/': { left: 0, right: 80, top: 173, bottom: 237 },
    '/reminders': { left: 80, right: 160, top: 173, bottom: 237 },
    '/archive': { left: 160, right: 240, top: 173, bottom: 237 },
    '/trash': { left: 240, right: 320, top: 173, bottom: 237 },
  },
};

function mockLayout({ card, boxes }: { card: Box; boxes: Record<string, Box> } = TWO_ROWS) {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const page = this instanceof HTMLElement ? this.dataset.galleryPage : undefined;
    const box = (page && boxes[page]) || card;
    return DOMRect.fromRect({
      x: box.left,
      y: box.top,
      width: box.right - box.left,
      height: box.bottom - box.top,
    });
  });
}

const buttons = () => screen.getAllByRole('button').map((button) => button.dataset.galleryPage);

describe('GallerySwitcher', () => {
  it('marks the current page and picks another', () => {
    const onSelect = vi.fn();
    render(
      <GallerySwitcher open current="/archive" hovered={null} vault={null} onSelect={onSelect} />,
    );
    expect(screen.getByRole('button', { name: 'Archive' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }));
    expect(onSelect).toHaveBeenCalledWith('/trash');
  });

  it('renders nothing while closed', () => {
    render(
      <GallerySwitcher open={false} current="/" hovered={null} vault={null} onSelect={vi.fn()} />,
    );
    expect(screen.queryByRole('navigation', { name: 'Gallery pages' })).toBeNull();
  });

  it('takes the exiting card out of the hit test', () => {
    const props = {
      current: '/',
      hovered: null,
      vault: { inside: true },
      onSelect: vi.fn(),
    } as const;
    const { rerender } = render(<GallerySwitcher open {...props} />);
    mockLayout();
    const card = screen.getByRole('navigation', { name: 'Gallery pages' });
    expect(switcherItemAt(200, 130)).toBe('vault');

    rerender(<GallerySwitcher open={false} {...props} />);

    expect(card).toBeInTheDocument();
    expect(card).toHaveAttribute('inert');
    expect(switcherItemAt(200, 130)).toBeNull();
  });

  it('maps a point near the card to the nearest segment', () => {
    render(
      <GallerySwitcher
        open
        current="/"
        hovered={null}
        vault={{ inside: false }}
        onSelect={vi.fn()}
      />,
    );
    mockLayout();
    // Inside each segment.
    expect(switcherItemAt(120, 130)).toBe('/reminders');
    expect(switcherItemAt(200, 130)).toBe('vault');
    expect(switcherItemAt(50, 200)).toBe('/');
    expect(switcherItemAt(150, 200)).toBe('/archive');
    expect(switcherItemAt(250, 200)).toBe('/trash');
    // The top row's empty corners belong to its nearer segment.
    expect(switcherItemAt(20, 130)).toBe('/reminders');
    expect(switcherItemAt(290, 130)).toBe('vault');
    // Forgiving: above the card and just below it still count.
    expect(switcherItemAt(200, 60)).toBe('vault');
    expect(switcherItemAt(50, 250)).toBe('/');
    // Far away: no segment, so releasing leaves the card open to tap.
    expect(switcherItemAt(150, 400)).toBeNull();
    expect(switcherItemAt(-100, 130)).toBeNull();
  });

  it('puts the vault toggle beside Reminders, centered on top of the other pages', () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <GallerySwitcher
        open
        current="/"
        hovered={null}
        vault={{ inside: false }}
        onSelect={onSelect}
      />,
    );
    const card = screen.getByRole('navigation', { name: 'Gallery pages' });
    expect(card).toHaveClass('grid-cols-6');
    // The order a screen reader and the keyboard follow: the top row, then the bottom.
    expect(buttons()).toEqual(['/reminders', 'vault', '/', '/archive', '/trash']);
    expect(screen.getByRole('button', { name: 'Reminders' })).toHaveClass(
      'col-span-2',
      'col-start-2',
    );
    expect(screen.getByRole('button', { name: 'Gallery' })).toHaveClass(
      'col-span-2',
      'col-start-1',
    );
    const enter = screen.getByRole('button', { name: 'Open the vault' });
    expect(enter).toHaveAttribute('aria-pressed', 'false');
    expect(enter).toHaveTextContent('Vault');
    fireEvent.click(enter);
    expect(onSelect).toHaveBeenCalledWith('vault');

    rerender(
      <GallerySwitcher
        open
        current="/"
        hovered={null}
        vault={{ inside: true }}
        onSelect={onSelect}
      />,
    );
    expect(screen.getByRole('button', { name: 'Leave the vault' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('lays the pages out in one row where the vault toggle is hidden', () => {
    render(<GallerySwitcher open current="/" hovered={null} vault={null} onSelect={vi.fn()} />);
    const card = screen.getByRole('navigation', { name: 'Gallery pages' });
    expect(card).toHaveClass('grid-cols-4');
    expect(card).not.toHaveClass('grid-cols-6');
    expect(buttons()).toEqual(['/', '/reminders', '/archive', '/trash']);
    for (const button of screen.getAllByRole('button')) {
      expect(button.className).not.toMatch(/\bcol-(span|start)-/);
    }
  });

  it('maps a point near the one-row card to the nearest segment', () => {
    render(<GallerySwitcher open current="/" hovered={null} vault={null} onSelect={vi.fn()} />);
    mockLayout(ONE_ROW);
    // Inside each segment.
    expect(switcherItemAt(40, 200)).toBe('/');
    expect(switcherItemAt(120, 200)).toBe('/reminders');
    expect(switcherItemAt(200, 200)).toBe('/archive');
    expect(switcherItemAt(280, 200)).toBe('/trash');
    // A finger sliding up from the dock: above the card still counts, by column.
    expect(switcherItemAt(120, 130)).toBe('/reminders');
    expect(switcherItemAt(300, 120)).toBe('/trash');
    // Just below it, and just past its sides.
    expect(switcherItemAt(200, 250)).toBe('/archive');
    expect(switcherItemAt(-10, 200)).toBe('/');
    expect(switcherItemAt(330, 200)).toBe('/trash');
    // Far away: no segment.
    expect(switcherItemAt(120, 100)).toBeNull();
    expect(switcherItemAt(160, 400)).toBeNull();
    expect(switcherItemAt(-100, 200)).toBeNull();
  });
});
