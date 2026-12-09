import { IconX } from '@tabler/icons-react';
import React, {
  ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

import { useTranslations } from 'next-intl';

import useModal, { FOCUSABLE_SELECTOR } from '@/client/hooks/ui/useModal';

interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: string | ReactNode;
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  preventOutsideClick?: boolean;
  preventEscapeKey?: boolean;
  showCloseButton?: boolean;
  size?: 'sm' | 'md' | 'lg' | 'xl' | 'full';
  icon?: ReactNode;
  footer?: ReactNode;
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  headerClassName?: string;
  betaBadge?: ReactNode;
  closeWithButton?: boolean;
  verticalAlign?: 'center' | 'top';
  /**
   * Keeps the dialog inside the viewport: the title and footer stay in
   * view and the content between them scrolls. For content whose height
   * depends on data (a field per item, a long list). Without it a dialog
   * taller than the viewport scrolls as a whole, title and footer included;
   * the same happens with it when the viewport is too short to leave a
   * useful scrolling area (the `tall` variant in tailwind.config.js).
   * Leave it off when the content opens menus that must spill past the
   * dialog's edge: a scrolling area clips them. It assumes the panel's own
   * padding (p-6): do not combine it with a className that changes that.
   */
  scrollBody?: boolean;
}

/**
 * A standardized modal component that handles:
 * - Backdrop overlay
 * - Modal content positioning
 * - Close button
 * - Outside click handling
 * - Escape key handling
 * - Focus trapping
 * - Customizable header with optional icon and beta badge
 * - Optional footer section
 * - Different size options
 * - Loading overlay capability
 * - Content taller than the viewport: the whole dialog scrolls, or with
 *   `scrollBody` only its content does
 */
const Modal: React.FC<ModalProps> = ({
  isOpen,
  onClose,
  title,
  children,
  className = '',
  contentClassName = '',
  preventOutsideClick = false,
  preventEscapeKey = false,
  showCloseButton = true,
  size = 'md',
  icon,
  footer,
  initialFocusRef,
  headerClassName = '',
  betaBadge,
  closeWithButton = true,
  verticalAlign = 'center',
  scrollBody = false,
}) => {
  const t = useTranslations();
  const [mounted, setMounted] = useState(false);
  const modalContentRef = useModal(
    isOpen,
    onClose,
    preventOutsideClick,
    preventEscapeKey,
  );

  // Track if component is mounted to avoid SSR hydration issues
  // This is a valid use case for setting state in an effect - we need to detect client-side mounting
  // before rendering the portal to prevent SSR hydration mismatches
  useLayoutEffect(() => {
    setMounted(true); // eslint-disable-line
  }, []);

  // Set focus on the specified element when the modal opens, falling back to
  // the first focusable element in the panel (or the panel itself)
  useEffect(() => {
    if (!isOpen || !mounted) return;

    if (initialFocusRef?.current) {
      initialFocusRef.current.focus();
      return;
    }

    const panel = modalContentRef.current;
    if (!panel || panel.contains(document.activeElement)) return;

    const firstFocusable = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
    (firstFocusable ?? panel).focus();
  }, [isOpen, mounted, initialFocusRef, modalContentRef]);

  // Calculate size classes
  const sizeClasses = useMemo(
    () =>
      ({
        sm: 'max-w-sm',
        md: 'max-w-lg',
        lg: 'max-w-2xl',
        xl: 'max-w-4xl',
        full: 'max-w-full mx-4',
      })[size],
    [size],
  );

  if (!isOpen) return null;

  // Check if header should be shown
  const showHeader = title || icon;
  // Only show divider if there's actually content in the header
  const showDivider = showHeader && title;

  // Extract z-index from className if provided
  const zIndexClass = className.match(/(!?z-\[?\d+\]?)/)?.[0] || 'z-50';

  const modalContent = (
    <div
      // The panel is centred by its own auto margins (see below), not by
      // items-center: a centred flex item taller than its container
      // overflows above the top edge, where no scrolling reaches it.
      //
      // --modal-inset is the gap kept between a tall panel and the viewport's
      // top and bottom edges: none on a phone, where a dialog may fill the
      // screen (AddToChatDialog does), 1rem from `sm` up. The overlay's
      // padding and the panel's height limit are both derived from it.
      className={`fixed inset-0 ${zIndexClass} flex items-start [--modal-inset:0rem] sm:[--modal-inset:1rem] ${verticalAlign === 'top' ? 'pt-16 pb-[var(--modal-inset)]' : 'py-[var(--modal-inset)]'} justify-center overflow-y-auto`}
      // Modals portal to document.body, so to the settings dialog's
      // close-on-outside-mousedown handler every click in here reads as
      // "outside" — which closed settings (unmounting this modal and its
      // handlers) the moment a confirm button was pressed. A modal stacked
      // above settings was necessarily opened FROM settings; interacting
      // with it must never close the dialog underneath.
      data-settings-portal
    >
      {/* Backdrop/overlay */}
      <div
        className="fixed inset-0 bg-black bg-opacity-40 animate-fade-in-fast"
        onClick={!preventOutsideClick ? onClose : undefined}
        aria-hidden="true"
      />

      {/* Modal container */}
      <div
        ref={modalContentRef}
        tabIndex={-1}
        className={`${sizeClasses} w-full ${verticalAlign === 'top' ? '' : 'my-auto'} ${scrollBody ? `flex flex-col ${verticalAlign === 'top' ? 'tall:max-h-[calc(100dvh_-_4rem_-_var(--modal-inset))]' : 'tall:max-h-[calc(100dvh_-_2_*_var(--modal-inset))]'}` : ''} bg-white dark:bg-surface-dark-base rounded-lg shadow-lg p-6 relative z-10 animate-modal-in focus:outline-none ${className.replace(/!?z-\[?\d+\]?/, '')}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? 'modal-title' : undefined}
      >
        {/* Beta badge positioning */}
        {betaBadge && (
          <div className="absolute -top-4 -start-4">{betaBadge}</div>
        )}

        {/* Close button - standalone if not in header */}
        {showCloseButton && !showHeader && (
          <button
            onClick={onClose}
            className={`text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white transition-colors ${
              closeWithButton
                ? 'absolute -top-4 -end-4 p-1 bg-gray-200 dark:bg-gray-700 rounded-full'
                : 'absolute top-4 end-4'
            }`}
            aria-label={t('common.closeModal')}
          >
            {closeWithButton ? (
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M6 18L18 6M6 6l12 12"
                />
              </svg>
            ) : (
              <IconX size={24} />
            )}
          </button>
        )}

        {/* Header with title and close button - only if title or icon exists */}
        {showHeader && (
          <div
            className={`flex shrink-0 justify-between items-center gap-3 ${showDivider ? 'border-b dark:border-gray-700 pb-3 mb-4' : 'mb-4'} ${headerClassName}`}
          >
            <div className="flex min-w-0 items-center">
              {icon && <div className="me-2">{icon}</div>}
              {title &&
                (typeof title === 'string' ? (
                  <h3
                    id="modal-title"
                    className="min-w-0 break-words text-xl font-semibold text-gray-800 dark:text-white"
                  >
                    {title}
                  </h3>
                ) : (
                  <div id="modal-title">{title}</div>
                ))}
            </div>

            {showCloseButton && (
              <button
                onClick={onClose}
                className={`text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white transition-colors ${closeWithButton ? 'absolute -top-4 -end-4 p-1 bg-gray-200 dark:bg-gray-700 rounded-full' : ''}`}
                aria-label={t('common.closeModal')}
              >
                {closeWithButton ? (
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    className="h-5 w-5"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M6 18L18 6M6 6l12 12"
                    />
                  </svg>
                ) : (
                  <IconX size={24} />
                )}
              </button>
            )}
          </div>
        )}

        {/* Modal content */}
        {/* With scrollBody the content scrolls edge to edge of the panel
            (the negative margin undoes the panel's padding), so the
            scrollbar sits at the panel's edge and focus rings are not cut. */}
        <div
          className={`modal-content ${scrollBody ? '-mx-6 min-h-0 flex-1 overflow-y-auto px-6' : ''} ${contentClassName}`}
        >
          {children}
        </div>

        {/* Footer if provided */}
        {footer && (
          <div
            className={`${scrollBody ? 'shrink-0 mt-4' : 'mt-6'} pt-4 border-t border-gray-200 dark:border-gray-700`}
          >
            {footer}
          </div>
        )}
      </div>
    </div>
  );

  // Use portal to render modal at document root to avoid z-index stacking issues
  // Wait for client-side mount to prevent SSR hydration mismatch
  if (!mounted) {
    return null;
  }

  return createPortal(modalContent, document.body);
};

export default Modal;
