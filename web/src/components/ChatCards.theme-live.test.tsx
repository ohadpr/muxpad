import type { ChatCard } from '@muxpad/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setServerTheme } from '../settings';
import { ChatCards } from './ChatCards';

/**
 * HTML CARDS MUST REPAINT IMMEDIATELY WHEN THE THEME SWITCHES.
 *
 * HtmlCard injects the resolved palette (`:root { --bg: ... }`, `background`,
 * `color-scheme`) into its sandboxed iframe `srcDoc`. It previously read
 * `document.documentElement.dataset.theme` during render without subscribing
 * to `useResolvedTheme()`, so switching themes left every HTML card painted in
 * the old theme until an unrelated re-render (the 30s age clock tick).
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../events', () => ({
  subscribe: () => () => {},
  subscribeResync: () => () => {},
}));

const htmlCard: ChatCard = {
  id: 'c-html',
  tab_id: 't1',
  name: 'quota',
  content: '<div>50%</div>',
  format: 'html',
  every_ms: null,
  created_at: 1000,
  updated_at: Date.now(),
};

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => ({ cards: [htmlCard] }) })),
  );
  setServerTheme('alucard');
  document.documentElement.style.setProperty('--bg', 'rgb(245, 244, 251)');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  setServerTheme(null);
  document.documentElement.style.removeProperty('--bg');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('HtmlCard live theme switching', () => {
  it('rebuilds srcDoc immediately on setServerTheme without waiting for the 30s clock tick', async () => {
    await act(async () => {
      root!.render(<ChatCards tabId="t1" />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const frameBefore = host!.querySelector<HTMLIFrameElement>('iframe.chat-card-frame');
    expect(frameBefore).not.toBeNull();
    expect(frameBefore?.getAttribute('srcdoc')).toContain('--bg:rgb(245, 244, 251)');

    // Switch theme (no timer advance — 0ms elapsed).
    document.documentElement.style.setProperty('--bg', 'rgb(40, 42, 54)');
    await act(async () => {
      setServerTheme('dracula');
    });

    const frameAfter = host!.querySelector<HTMLIFrameElement>('iframe.chat-card-frame');
    expect(frameAfter?.getAttribute('srcdoc')).toContain('--bg:rgb(40, 42, 54)');
  });
});
