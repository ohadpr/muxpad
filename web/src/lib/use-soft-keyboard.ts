import { useEffect, useState } from 'react';
import { softKeyboardOpen } from './keyboard-inset';

/**
 * Whether a soft keyboard is up, as a value a component can render on.
 *
 * `focusin`/`focusout` on the DOCUMENT, not on an element: focus moves between
 * the composer, the send button and whatever the user taps next, and these two
 * BUBBLE where `focus`/`blur` do not — so one listener sees every change
 * without a ref to anything.
 *
 * `focusout` fires BEFORE the next element takes focus, and its `relatedTarget`
 * is where focus is going. Reading `document.activeElement` in that moment
 * gives `body` (or the old element, depending on the browser), so moving from
 * one text field to another would report the keyboard closing and reopening —
 * a bar that flickers back in for a frame between two taps. The handler is
 * therefore deferred to a microtask, by which point focus has landed and
 * `softKeyboardOpen` reads the element that actually has it.
 */
export function useSoftKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    const read = () => {
      if (live) setOpen(softKeyboardOpen());
    };
    // After focus has settled — see above.
    const onChange = () => void Promise.resolve().then(read);
    read();
    document.addEventListener('focusin', onChange);
    document.addEventListener('focusout', onChange);
    return () => {
      live = false;
      document.removeEventListener('focusin', onChange);
      document.removeEventListener('focusout', onChange);
    };
  }, []);
  return open;
}
