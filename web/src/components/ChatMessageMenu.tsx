/**
 * The long-press menu on an assistant message — the TOUCH home of a message's
 * verbs.
 *
 * A pointer device reveals "Fork from here" on hover, under the message it
 * belongs to. A phone has no hover, so showing the button under EVERY
 * assistant message would put a row of chrome after each reply and a fork
 * one stray thumb away. On touch the button is gone (ChatFork.css) and the
 * verbs live here instead, behind a deliberate hold — the gesture every
 * messaging app already taught people.
 *
 * Holding a message also means the platform's own text selection would race
 * this menu, so on touch the message is not selectable (ChatFork.css) and the
 * menu carries "Copy" for the whole message.
 */
import { useCallback, useRef, useState } from 'react';
import type { ReactNode, PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { writeClipboard } from '../lib/clipboard-write';
import { useDismissable } from '../lib/use-dismissable';
import { useLongPress } from '../use-long-press';

export interface MessageMenuItem {
  label: string;
  onSelect: () => void;
}

/** What a hold on this message offers. Pure, so the rule is testable. */
export function messageMenuItems(
  text: string,
  onFork: (() => void) | undefined,
): MessageMenuItem[] {
  const items: MessageMenuItem[] = [{ label: 'Copy', onSelect: () => void writeClipboard(text) }];
  if (onFork) items.push({ label: 'Fork from here', onSelect: onFork });
  return items;
}

/**
 * Touch long-press wiring for one message. Spread `handlers` on the message's
 * element and render `menu` beside it. Mouse and pen are ignored by the hook,
 * so desktop is untouched.
 */
export function useMessageMenu(items: () => MessageMenuItem[]): {
  handlers: ReturnType<typeof useLongPress>['handlers'];
  pressing: boolean;
  menu: ReactNode;
} {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const point = useRef({ x: 0, y: 0 });
  const { pressing, handlers } = useLongPress({
    onLongPress: () => {
      // A selection the platform began under the same hold would sit behind
      // the menu, highlighted, with its own callout waiting.
      window.getSelection?.()?.removeAllRanges();
      setAt({ ...point.current });
    },
    fireOnTimer: true, // in-page menu — see the hook's iOS note
  });
  const close = useCallback(() => setAt(null), []);
  return {
    pressing,
    handlers: {
      ...handlers,
      onPointerDown: (e: ReactPointerEvent) => {
        point.current = { x: e.clientX, y: e.clientY };
        handlers.onPointerDown(e);
      },
    },
    menu: at ? <MessageMenu x={at.x} y={at.y} items={items()} onDismiss={close} /> : null,
  };
}

function MessageMenu({
  x,
  y,
  items,
  onDismiss,
}: {
  x: number;
  y: number;
  items: MessageMenuItem[];
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismissable(true, ref, onDismiss);
  // Approximate size, enough to keep every row on screen near an edge.
  const W = 200;
  const H = 8 + items.length * 44;
  const left = Math.max(8, Math.min(x - W / 2, window.innerWidth - W - 8));
  // Above the finger when there is room, so the thumb does not cover it.
  const top = Math.max(
    8,
    Math.min(y - H - 12 >= 8 ? y - H - 12 : y + 12, window.innerHeight - H - 8),
  );
  return createPortal(
    // React bubbles portal events to the message that owns the menu; a tap on
    // a row must not start a fresh hold on the message underneath.
    // biome-ignore lint/a11y/useKeyWithClickEvents: portal event-bubbling barrier; menu items inside are real buttons
    <div
      ref={ref}
      className="chat-msg-menu"
      style={{ left, top }}
      role="menu"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {items.map((it) => (
        <button
          key={it.label}
          type="button"
          role="menuitem"
          className="chat-msg-menu-item"
          onClick={() => {
            onDismiss();
            it.onSelect();
          }}
        >
          {it.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}
