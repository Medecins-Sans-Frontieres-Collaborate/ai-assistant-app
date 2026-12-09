import React from 'react';

import Modal from '@/components/UI/Modal';

import { fireEvent, render, screen } from '@/__tests__/testUtils';
import '@testing-library/jest-dom';
import { describe, expect, it, vi } from 'vitest';

describe('Modal', () => {
  it('does not render when isOpen is false', () => {
    const mockOnClose = vi.fn();
    const { container } = render(
      <Modal isOpen={false} onClose={mockOnClose}>
        <div>Modal Content</div>
      </Modal>,
    );

    expect(container.firstChild).toBeNull();
  });

  it('renders when isOpen is true', () => {
    const mockOnClose = vi.fn();
    render(
      <Modal isOpen={true} onClose={mockOnClose}>
        <div>Modal Content</div>
      </Modal>,
    );

    expect(screen.getByText('Modal Content')).toBeInTheDocument();
  });

  it('renders title when provided', () => {
    const mockOnClose = vi.fn();
    render(
      <Modal isOpen={true} onClose={mockOnClose} title="Test Modal Title">
        <div>Content</div>
      </Modal>,
    );

    expect(screen.getByText('Test Modal Title')).toBeInTheDocument();
  });

  it('renders with different size classes', () => {
    const mockOnClose = vi.fn();

    const { rerender } = render(
      <Modal isOpen={true} onClose={mockOnClose} size="sm">
        <div>Content</div>
      </Modal>,
    );

    let modalContainer = document.body.querySelector('[role="dialog"]');
    expect(modalContainer).toHaveClass('max-w-sm');

    rerender(
      <Modal isOpen={true} onClose={mockOnClose} size="lg">
        <div>Content</div>
      </Modal>,
    );

    modalContainer = document.body.querySelector('[role="dialog"]');
    expect(modalContainer).toHaveClass('max-w-2xl');

    rerender(
      <Modal isOpen={true} onClose={mockOnClose} size="xl">
        <div>Content</div>
      </Modal>,
    );

    modalContainer = document.body.querySelector('[role="dialog"]');
    expect(modalContainer).toHaveClass('max-w-4xl');
  });

  it('renders close button by default', () => {
    const mockOnClose = vi.fn();
    render(
      <Modal isOpen={true} onClose={mockOnClose} title="Test">
        <div>Content</div>
      </Modal>,
    );

    const closeButton = screen.getByLabelText('Close modal');
    expect(closeButton).toBeInTheDocument();
  });

  it('does not render close button when showCloseButton is false', () => {
    const mockOnClose = vi.fn();
    render(
      <Modal
        isOpen={true}
        onClose={mockOnClose}
        showCloseButton={false}
        title="Test"
      >
        <div>Content</div>
      </Modal>,
    );

    const closeButton = screen.queryByLabelText('Close modal');
    expect(closeButton).not.toBeInTheDocument();
  });

  it('calls onClose when close button is clicked', () => {
    const mockOnClose = vi.fn();
    render(
      <Modal isOpen={true} onClose={mockOnClose} title="Test">
        <div>Content</div>
      </Modal>,
    );

    const closeButton = screen.getByLabelText('Close modal');
    fireEvent.click(closeButton);

    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose when backdrop is clicked', () => {
    const mockOnClose = vi.fn();
    render(
      <Modal isOpen={true} onClose={mockOnClose}>
        <div>Content</div>
      </Modal>,
    );

    const backdrop = document.body.querySelector('.bg-black.bg-opacity-40');
    expect(backdrop).toBeInTheDocument();

    if (backdrop) {
      fireEvent.click(backdrop);
      expect(mockOnClose).toHaveBeenCalledTimes(1);
    }
  });

  it('does not call onClose when backdrop is clicked if preventOutsideClick is true', () => {
    const mockOnClose = vi.fn();
    const { container } = render(
      <Modal isOpen={true} onClose={mockOnClose} preventOutsideClick={true}>
        <div>Content</div>
      </Modal>,
    );

    const backdrop = container.querySelector('.bg-black.bg-opacity-40');
    if (backdrop) {
      fireEvent.click(backdrop);
      expect(mockOnClose).not.toHaveBeenCalled();
    }
  });

  it('renders footer when provided', () => {
    const mockOnClose = vi.fn();
    const footer = <div>Footer Content</div>;

    render(
      <Modal isOpen={true} onClose={mockOnClose} footer={footer}>
        <div>Content</div>
      </Modal>,
    );

    expect(screen.getByText('Footer Content')).toBeInTheDocument();
  });

  it('renders icon when provided', () => {
    const mockOnClose = vi.fn();
    const icon = <svg data-testid="modal-icon">Icon</svg>;

    render(
      <Modal isOpen={true} onClose={mockOnClose} icon={icon} title="Test">
        <div>Content</div>
      </Modal>,
    );

    expect(screen.getByTestId('modal-icon')).toBeInTheDocument();
  });

  it('renders beta badge when provided', () => {
    const mockOnClose = vi.fn();
    const betaBadge = <span data-testid="beta-badge">Beta</span>;

    render(
      <Modal isOpen={true} onClose={mockOnClose} betaBadge={betaBadge}>
        <div>Content</div>
      </Modal>,
    );

    expect(screen.getByTestId('beta-badge')).toBeInTheDocument();
  });

  it('has correct aria attributes', () => {
    const mockOnClose = vi.fn();
    render(
      <Modal isOpen={true} onClose={mockOnClose} title="Test Modal">
        <div>Content</div>
      </Modal>,
    );

    const modal = document.body.querySelector('[role="dialog"]');
    expect(modal).toHaveAttribute('aria-modal', 'true');
    expect(modal).toHaveAttribute('aria-labelledby', 'modal-title');
  });

  it('renders children content', () => {
    const mockOnClose = vi.fn();
    render(
      <Modal isOpen={true} onClose={mockOnClose}>
        <div>
          <p>First paragraph</p>
          <p>Second paragraph</p>
        </div>
      </Modal>,
    );

    expect(screen.getByText('First paragraph')).toBeInTheDocument();
    expect(screen.getByText('Second paragraph')).toBeInTheDocument();
  });

  it('applies custom className', () => {
    const mockOnClose = vi.fn();
    render(
      <Modal isOpen={true} onClose={mockOnClose} className="custom-modal-class">
        <div>Content</div>
      </Modal>,
    );

    // The className is applied to the modal dialog
    const modal = document.body.querySelector('[role="dialog"]');
    expect(modal?.className).toContain('custom-modal-class');
  });

  it('applies custom contentClassName', () => {
    const mockOnClose = vi.fn();
    render(
      <Modal
        isOpen={true}
        onClose={mockOnClose}
        contentClassName="custom-content-class"
      >
        <div>Content</div>
      </Modal>,
    );

    const contentDiv = document.body.querySelector('.modal-content');
    expect(contentDiv).toHaveClass('custom-content-class');
  });

  it('moves initial focus to initialFocusRef when provided', () => {
    const Wrapper = () => {
      const inputRef = React.useRef<HTMLInputElement>(null);
      return (
        <Modal isOpen={true} onClose={vi.fn()} initialFocusRef={inputRef}>
          <button>Other</button>
          <input ref={inputRef} data-testid="target-input" />
        </Modal>
      );
    };

    render(<Wrapper />);

    expect(screen.getByTestId('target-input')).toHaveFocus();
  });

  it('falls back to the first focusable element when initialFocusRef is absent', () => {
    render(
      <Modal isOpen={true} onClose={vi.fn()} showCloseButton={false}>
        <button>First Action</button>
        <button>Second Action</button>
      </Modal>,
    );

    expect(screen.getByText('First Action')).toHaveFocus();
  });

  it('focuses the panel itself when nothing inside is focusable', () => {
    render(
      <Modal isOpen={true} onClose={vi.fn()} showCloseButton={false}>
        <p>Plain text</p>
      </Modal>,
    );

    expect(document.body.querySelector('[role="dialog"]')).toHaveFocus();
  });

  it('cycles Tab focus within the modal', () => {
    render(
      <Modal isOpen={true} onClose={vi.fn()} showCloseButton={false}>
        <button>First Action</button>
        <button>Last Action</button>
      </Modal>,
    );

    const first = screen.getByText('First Action');
    const last = screen.getByText('Last Action');

    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(first).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
  });

  it('restores focus to the previously focused element when the modal closes', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();

    const { rerender } = render(
      <Modal isOpen={true} onClose={vi.fn()} title="Test">
        <button>Inside</button>
      </Modal>,
    );

    expect(trigger).not.toHaveFocus();

    rerender(
      <Modal isOpen={false} onClose={vi.fn()} title="Test">
        <button>Inside</button>
      </Modal>,
    );

    expect(trigger).toHaveFocus();
    trigger.remove();
  });

  it('marks its portal root as a settings portal so stacked dialogs do not close settings', () => {
    // The settings dialog closes on any mousedown outside its own DOM tree.
    // Modals portal to document.body, so without this attribute clicking a
    // confirm button inside a modal opened FROM settings closed the whole
    // settings dialog before the button's handler could run.
    render(
      <Modal isOpen={true} onClose={vi.fn()}>
        <div>Content</div>
      </Modal>,
    );

    const portalRoot = document.body.querySelector('[data-settings-portal]');
    expect(portalRoot).not.toBeNull();
    expect(portalRoot).toContainElement(
      document.body.querySelector('.modal-content') as HTMLElement,
    );
  });

  // jsdom lays nothing out, so these hold the classes the layout rests on.
  // browser-harness/scripts/variable-modal-overflow.py measures the result.
  describe('content taller than the viewport', () => {
    const overlayOf = (dialog: HTMLElement) => dialog.parentElement!;

    it('centres the panel with auto margins, so its top stays in reach of scrolling', () => {
      render(
        <Modal isOpen={true} onClose={vi.fn()}>
          <div>Modal Content</div>
        </Modal>,
      );
      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveClass('my-auto');
      expect(overlayOf(dialog)).toHaveClass('overflow-y-auto', 'items-start');
      expect(overlayOf(dialog)).not.toHaveClass('items-center');
    });

    it('scrolls the whole dialog by default', () => {
      render(
        <Modal isOpen={true} onClose={vi.fn()} footer={<div>Footer</div>}>
          <div>Modal Content</div>
        </Modal>,
      );
      const content = screen.getByText('Modal Content').parentElement!;
      expect(content).toHaveClass('modal-content');
      expect(content).not.toHaveClass('overflow-y-auto');
      expect(screen.getByRole('dialog').className).not.toContain('max-h-');
    });

    it('with scrollBody keeps the dialog in the viewport and scrolls only the content', () => {
      render(
        <Modal
          isOpen={true}
          onClose={vi.fn()}
          title="Title"
          footer={<div>Footer</div>}
          scrollBody
        >
          <div>Modal Content</div>
        </Modal>,
      );
      const dialog = screen.getByRole('dialog');
      // Only where the viewport is tall enough (the `tall` variant): in a
      // short one the limit is off and the whole dialog scrolls.
      expect(dialog).toHaveClass(
        'flex',
        'flex-col',
        'tall:max-h-[calc(100dvh_-_2_*_var(--modal-inset))]',
      );
      expect(dialog.className).not.toMatch(/(^|\s)max-h-/);
      expect(screen.getByText('Modal Content').parentElement).toHaveClass(
        'min-h-0',
        'flex-1',
        'overflow-y-auto',
      );
      // The title and the footer do not give up height to the content.
      expect(screen.getByText('Footer').parentElement).toHaveClass('shrink-0');
      expect(
        screen.getByText('Title').parentElement!.parentElement,
      ).toHaveClass('shrink-0');
    });

    it('with scrollBody leaves room for the offset of a top-aligned dialog', () => {
      render(
        <Modal isOpen={true} onClose={vi.fn()} verticalAlign="top" scrollBody>
          <div>Modal Content</div>
        </Modal>,
      );
      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveClass(
        'tall:max-h-[calc(100dvh_-_4rem_-_var(--modal-inset))]',
      );
      expect(dialog).not.toHaveClass('my-auto');
      expect(overlayOf(dialog)).toHaveClass('pt-16', 'pb-[var(--modal-inset)]');
    });

    it('keeps no gap to the screen edges on a phone, where a dialog may fill the screen', () => {
      render(
        <Modal isOpen={true} onClose={vi.fn()}>
          <div>Modal Content</div>
        </Modal>,
      );
      expect(overlayOf(screen.getByRole('dialog'))).toHaveClass(
        '[--modal-inset:0rem]',
        'sm:[--modal-inset:1rem]',
        'py-[var(--modal-inset)]',
      );
    });
  });

  // A dialog taller than the viewport is scrolled by the overlay's scrollbar,
  // and a press there is a press on the overlay: not a press outside.
  describe('a press on a scrollbar', () => {
    /** An element 400 wide whose client box is 385 wide: a 15px scrollbar. */
    const scrolling = (element: HTMLElement, contentHeight = 900) => {
      const sizes = {
        clientWidth: 385,
        clientHeight: 300,
        scrollWidth: 385,
        scrollHeight: contentHeight,
        clientLeft: 0,
        clientTop: 0,
      };
      Object.entries(sizes).forEach(([name, value]) =>
        Object.defineProperty(element, name, { value, configurable: true }),
      );
      element.getBoundingClientRect = () =>
        ({ left: 0, top: 0, right: 400, bottom: 300 }) as DOMRect;
    };
    const press = (target: Element, clientX: number) =>
      fireEvent.mouseDown(target, { clientX, clientY: 100 });
    const open = async (onClose: () => void) => {
      vi.useFakeTimers();
      render(
        <Modal isOpen={true} onClose={onClose}>
          <div>Modal Content</div>
        </Modal>,
      );
      // The outside-press listener is attached a moment after opening.
      await vi.advanceTimersByTimeAsync(20);
      vi.useRealTimers();
      return screen.getByRole('dialog').parentElement!;
    };

    it('closes on the last pixel of the overlay and stays open on the first of its scrollbar', async () => {
      const onClose = vi.fn();
      const overlay = await open(onClose);
      scrolling(overlay);
      press(overlay, 385);
      press(overlay, 399);
      expect(onClose).not.toHaveBeenCalled();
      press(overlay, 384);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('closes on a press anywhere on an overlay that does not scroll', async () => {
      const onClose = vi.fn();
      const overlay = await open(onClose);
      scrolling(overlay, 300);
      press(overlay, 399);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('closes on a press on something with no box of its own', async () => {
      const onClose = vi.fn();
      await open(onClose);
      // jsdom gives every element a zero client box, as an inline one has.
      const outside = document.createElement('span');
      document.body.appendChild(outside);
      press(outside, 10);
      outside.remove();
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});
