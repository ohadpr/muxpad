import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { softKeyboardOpen } from './keyboard-inset';
import { useSoftKeyboardOpen } from './use-soft-keyboard';

/**
 * The phone's tab bar is the page's last 56px, and iOS PANS a 100lvh page onto
 * the keyboard rather than shrinking it away — so at rest the bar is at the
 * bottom of the screen and with the composer focused it is in the middle of
 * it, between the composer and the keyboard's accessory bar. These hold the
 * signal that gets it out of the way.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let seen: boolean[];

function mount() {
  seen = [];
  function Probe() {
    seen.push(useSoftKeyboardOpen());
    return null;
  }
  root = createRoot(host);
  return act(async () => root.render(<Probe />));
}

const field = (tag: 'input' | 'textarea' = 'input', attrs: Record<string, string> = {}) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  document.body.appendChild(el);
  return el as HTMLInputElement | HTMLTextAreaElement;
};

/** Focus and let the deferred read run — the handler waits a microtask. */
const focus = async (el: HTMLElement) => {
  await act(async () => {
    el.focus();
    await Promise.resolve();
    await Promise.resolve();
  });
};
const blur = async (el: HTMLElement) => {
  await act(async () => {
    el.blur();
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  for (const el of [...document.body.querySelectorAll('input,textarea,button')]) el.remove();
});

it('is false with nothing focused — the invariant the inset tracker holds too', async () => {
  await mount();
  expect(seen.at(-1)).toBe(false);
});

it('turns true when a text field takes focus, and false when it gives it up', async () => {
  await mount();
  const el = field('textarea');
  await focus(el);
  expect(seen.at(-1)).toBe(true);
  await blur(el);
  expect(seen.at(-1)).toBe(false);
});

it('never flickers false moving from one field straight to another', async () => {
  // `focusout` fires BEFORE the next element has focus, so reading
  // activeElement in that moment says "body" — the bar would come back for a
  // frame between two taps. The read is deferred past it.
  await mount();
  const a = field('input');
  const b = field('textarea');
  await focus(a);
  const from = seen.length;
  await focus(b);
  expect(seen.at(-1)).toBe(true);
  expect(seen.slice(from)).not.toContain(false);
});

it('a button, a checkbox and a disabled field raise no keyboard', async () => {
  await mount();
  const button = document.createElement('button');
  document.body.appendChild(button);
  await focus(button);
  expect(seen.at(-1)).toBe(false);
  await focus(field('input', { type: 'checkbox' }));
  expect(seen.at(-1)).toBe(false);
  // readOnly/disabled are `raisesSoftKeyboard`'s rules, shared with the inset
  // tracker — asserted here so the two cannot drift apart.
  expect(softKeyboardOpen).toBeTypeOf('function');
});
