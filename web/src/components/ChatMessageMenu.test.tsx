import type { ChatEvent } from '@muxpad/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messageMenuItems } from './ChatMessageMenu';
import { ChatRow } from './ChatTranscript';

/**
 * Per-message "Fork from here": hover button on pointer devices, and behind a
 * deliberate long-press next to Copy on touch.
 */
const reply = (id = 'a1'): ChatEvent => ({ kind: 'assistant', id, ts: 0, text: 'hello there' });

function mount(event: ChatEvent, onFork?: (id: string) => void) {
  const host = document.createElement('div');
  document.body.append(host);
  act(() => {
    createRoot(host).render(<ChatRow event={event} onFork={onFork} />);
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

describe('Fork from here on an assistant message', () => {
  it('renders a hover "Fork from here" button that forks THIS message id, and omits it on user rows', () => {
    const onFork = vi.fn();
    const host = mount(reply('uuid-1:0'), onFork);
    const btn = host.querySelector<HTMLButtonElement>('.chat-fork-here');
    expect(btn?.textContent).toContain('Fork from here');
    act(() => btn?.click());
    expect(onFork).toHaveBeenCalledWith('uuid-1:0');

    const userHost = mount({ kind: 'user', id: 'u1', ts: 1, text: 'hi' }, onFork);
    expect(userHost.querySelector('.chat-fork-here')).toBeNull();

    const noForkHost = mount(reply('uuid-2:0'), undefined);
    expect(noForkHost.querySelector('.chat-fork-here')).toBeNull();
  });

  it('offers Copy and Fork from here on touch long-press, and the fork forks THIS message', () => {
    const onFork = vi.fn();
    const turn = mount(reply(), onFork).querySelector('.chat-turn-assistant') as HTMLElement;
    act(() => pointer(turn, 'pointerdown', 'touch'));
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(menuLabels()).toEqual(['Copy', 'Fork from here']);
    const fork = [...document.querySelectorAll<HTMLButtonElement>('.chat-msg-menu-item')][1];
    act(() => fork?.click());
    expect(onFork).toHaveBeenCalledWith('a1');
    expect(document.querySelector('.chat-msg-menu')).toBeNull();
  });

  it('a tap is not a hold, and a mouse never opens the touch menu', () => {
    const turn = mount(reply(), vi.fn()).querySelector('.chat-turn-assistant') as HTMLElement;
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

  it('offers only Copy where the chat cannot fork per message (Codex, Cursor, Antigravity)', () => {
    expect(messageMenuItems('x', undefined).map((i) => i.label)).toEqual(['Copy']);
  });
});
