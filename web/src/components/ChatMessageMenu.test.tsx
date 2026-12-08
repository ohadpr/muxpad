import type { ChatEvent } from '@muxpad/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatRow } from './ChatTranscript';

/**
 * The touch long-press menu on an assistant message: behind a deliberate
 * hold, carrying Copy for the whole message.
 */
const reply = (id = 'a1'): ChatEvent => ({ kind: 'assistant', id, ts: 0, text: 'hello there' });

function mount(event: ChatEvent) {
  const host = document.createElement('div');
  document.body.append(host);
  act(() => {
    createRoot(host).render(<ChatRow event={event} />);
  });
  return host;
}

function pointer(el: Element, type: string, pointerType: string) {
  const e = new MouseEvent(type, { bubbles: true, clientX: 100, clientY: 300 });
  Object.defineProperty(e, 'pointerType', { value: pointerType });
  el.dispatchEvent(e);
}

const menuLabels = () =>
  [...document.querySelectorAll('.chat-msg-menu-item')].map((b) => b.textContent);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('the long-press menu on an assistant message', () => {
  it('offers only Copy on touch long-press, and closes when it is chosen', () => {
    const turn = mount(reply()).querySelector('.chat-turn-assistant') as HTMLElement;
    act(() => pointer(turn, 'pointerdown', 'touch'));
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(menuLabels()).toEqual(['Copy']);
    const copy = document.querySelector<HTMLButtonElement>('.chat-msg-menu-item');
    act(() => copy?.click());
    expect(document.querySelector('.chat-msg-menu')).toBeNull();
  });

  it('puts no per-message fork control on an assistant message', () => {
    const host = mount(reply());
    expect(host.textContent).not.toMatch(/fork/i);
    expect(host.querySelector('button')).toBeNull();
  });

  it('a tap is not a hold, and a mouse never opens the touch menu', () => {
    const turn = mount(reply()).querySelector('.chat-turn-assistant') as HTMLElement;
    act(() => pointer(turn, 'pointerdown', 'touch'));
    act(() => pointer(turn, 'pointerup', 'touch'));
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(document.querySelector('.chat-msg-menu')).toBeNull();
    act(() => pointer(turn, 'pointerdown', 'mouse'));
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(document.querySelector('.chat-msg-menu')).toBeNull();
  });
});
