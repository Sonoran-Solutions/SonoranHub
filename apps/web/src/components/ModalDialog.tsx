import { useEffect, useRef, useState, type ReactNode } from 'react';

import {
  MOBILE_BREAKPOINT_PX,
  defaultBoardViewMode,
  parseSafeMarkdown,
  type BoardViewMode,
  type MarkdownInlineToken,
} from '../ticketsViewModel.js';

export interface ModalDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly titleId: string;
  readonly className?: string;
  readonly lightDismiss?: boolean;
  readonly children: ReactNode;
}

export function ModalDialog({
  open,
  onClose,
  titleId,
  className = 'hub-dialog',
  lightDismiss = true,
  children,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = '';
      onCloseRef.current();
    };
    dialog.addEventListener('close', handleClose);

    let cleanupFallback: (() => void) | undefined;
    if (lightDismiss && !('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (event: PointerEvent) => {
        const rect = dialog.getBoundingClientRect();
        return (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        );
      };
      const onPointerDown = (event: PointerEvent) => {
        pressedOutside = event.target === dialog && isOutside(event);
      };
      const onPointerUp = (event: PointerEvent) => {
        if (pressedOutside && event.target === dialog && isOutside(event)) {
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      cleanupFallback = () => {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
      cleanupFallback?.();
    };
  }, [lightDismiss]);

  const dialogAttrs: Record<string, string> = {
    closedby: lightDismiss ? 'any' : 'closerequest',
  };

  return (
    <dialog aria-labelledby={titleId} className={className} ref={dialogRef} {...dialogAttrs}>
      {open ? children : null}
    </dialog>
  );
}

export function useResponsiveBoardView(): {
  readonly viewMode: BoardViewMode;
  readonly isNarrowViewport: boolean;
  readonly setViewMode: (mode: BoardViewMode) => void;
} {
  const [userChoice, setUserChoice] = useState<BoardViewMode | null>(null);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < MOBILE_BREAKPOINT_PX : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const media = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT_PX - 1}px)`);
    const update = () => setIsNarrowViewport(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  const autoMode = defaultBoardViewMode(isNarrowViewport ? MOBILE_BREAKPOINT_PX - 1 : 1280);
  return {
    viewMode: userChoice ?? autoMode,
    isNarrowViewport,
    setViewMode: (mode: BoardViewMode) => setUserChoice(mode),
  };
}

function renderInlineTokens(tokens: readonly MarkdownInlineToken[]): ReactNode {
  return tokens.map((token, idx) => {
    switch (token.type) {
      case 'code':
        return (
          <code className="md-inline-code" key={idx}>
            {token.value}
          </code>
        );
      case 'strong':
        return <strong key={idx}>{token.value}</strong>;
      case 'em':
        return <em key={idx}>{token.value}</em>;
      case 'link':
        return (
          <a
            className="external-link"
            href={token.href}
            key={idx}
            rel="noreferrer noopener"
            target="_blank"
          >
            {token.label} ↗
          </a>
        );
      case 'text':
      default:
        return <span key={idx}>{token.value}</span>;
    }
  });
}

export function SafeMarkdownView({ content }: { readonly content: string }) {
  const blocks = parseSafeMarkdown(content);
  if (blocks.length === 0) {
    return <p className="muted">No description provided.</p>;
  }

  return (
    <div className="safe-markdown">
      {blocks.map((block, index) => {
        switch (block.type) {
          case 'heading': {
            const Tag = `h${Math.min(6, Math.max(3, block.level + 2))}` as
              'h3' | 'h4' | 'h5' | 'h6';
            return <Tag key={index}>{renderInlineTokens(block.children)}</Tag>;
          }
          case 'paragraph':
            return <p key={index}>{renderInlineTokens(block.children)}</p>;
          case 'unordered_list':
            return (
              <ul key={index}>
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx}>{renderInlineTokens(item)}</li>
                ))}
              </ul>
            );
          case 'ordered_list':
            return (
              <ol key={index}>
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx}>{renderInlineTokens(item)}</li>
                ))}
              </ol>
            );
          case 'blockquote':
            return <blockquote key={index}>{renderInlineTokens(block.children)}</blockquote>;
          case 'code_block':
            return (
              <pre className="md-code-block" key={index}>
                <code>{block.code}</code>
              </pre>
            );
        }
      })}
    </div>
  );
}
