import { afterEach, expect, it } from 'vitest';
import { installKeyboardModality } from './keyboard-modality';

let uninstall: () => void = () => {};
afterEach(() => {
  uninstall();
  uninstall = () => {};
});

const key = (init: KeyboardEventInit, target: EventTarget = document) =>
  target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ...init }));
const point = (target: EventTarget = document) =>
  target.dispatchEvent(new Event('pointerdown', { bubbles: true }));
const kbd = () => document.documentElement.hasAttribute('data-kbd');

it('a navigation key sets the flag and a pointerdown clears it', () => {
  uninstall = installKeyboardModality();
  expect(kbd()).toBe(false);
  key({ key: 'Tab' });
  expect(kbd()).toBe(true);
  point();
  expect(kbd()).toBe(false);
  key({ key: 'ArrowDown' });
  expect(kbd()).toBe(true);
});

it('shortcut chords and bare modifiers do not count as keyboard navigation', () => {
  // ⌘K from a clicked row must not light up that row's controls.
  uninstall = installKeyboardModality();
  key({ key: 'k', metaKey: true });
  key({ key: 'k', ctrlKey: true });
  key({ key: 'x', altKey: true });
  key({ key: 'Shift' });
  key({ key: 'Meta' });
  key({ key: 'Control' });
  key({ key: 'Alt' });
  expect(kbd()).toBe(false);
});

it('capture phase sees events even when a child stops propagation', () => {
  uninstall = installKeyboardModality();
  const child = document.createElement('button');
  document.body.appendChild(child);
  child.addEventListener('keydown', (e) => e.stopPropagation());
  child.addEventListener('pointerdown', (e) => e.stopPropagation());
  try {
    key({ key: 'Tab' }, child);
    expect(kbd()).toBe(true);
    point(child);
    expect(kbd()).toBe(false);
  } finally {
    child.remove();
  }
});

it('uninstall removes the listeners and clears the flag', () => {
  const stop = installKeyboardModality();
  key({ key: 'Tab' });
  expect(kbd()).toBe(true);
  stop();
  expect(kbd()).toBe(false);
  key({ key: 'Tab' });
  expect(kbd()).toBe(false);
});
