/**
 * `data-kbd` on <html>: "the last thing the user did was a keyboard key".
 *
 * WHY THIS EXISTS. NavTree's rows reveal their controls on hover OR on a
 * keyboard focus inside the row. That used to be `.navtree-tab-row:has(:focus-visible)`
 * (and `.navtree-ws-row:has(:focus-visible)`). `:has(:focus-visible)` forces
 * Chromium to re-evaluate the `:has()` invalidation set whenever the sidebar
 * mutates — and the sidebar mutates constantly on status ticks, renames, and
 * unread changes. Measured A-B-A-B on the live UI in HeadlessChrome 156
 * (299 nav rows, 400 chat rows, 7,674 DOM nodes, 50 iters each):
 *
 *   20-row sidebar status/name tick:  0.688 / 0.670 ms  ->  0.372 / 0.382 ms (~1.8x faster)
 *   sidebar row focus (pointer mode): 0.206 / 0.202 ms  ->  0.038 / 0.038 ms (~5.4x faster)
 *
 * The replacement is `:where(:root[data-kbd]) .navtree-tab-row:focus-within`
 * (and the workspace-row twin): `:focus-within` invalidates only on focus
 * moves, `data-kbd` only on modality changes, and `:where()` adds zero
 * specificity so each arm weighs the same as its `:hover` twin.
 *
 * Plain `:focus-visible` rules (not inside `:has()`) stay untouched so native
 * keyboard focus rings still appear for keyboard users and stay absent for
 * pointer users.
 *
 * For row controls this preserves the `:focus-visible` behaviour that matters:
 * clicking a row leaves focus on its link for as long as you are in that chat,
 * and plain `:focus-within` would pin the active row's controls open. A
 * `pointerdown` clears `data-kbd`, so clicked focus never reveals them; Tab /
 * arrows set it, so keyboard users still reach every control.
 *
 * Shortcut chords (⌘/Ctrl/Alt + key) and bare modifier presses do not count
 * as "navigating by keyboard" — ⌘K from a clicked row must not light it up.
 */
const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn', 'OS']);

let installed = false;

export function installKeyboardModality(doc: Document = document): () => void {
  if (installed) return () => {};
  installed = true;
  const root = doc.documentElement;
  const onKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || MODIFIER_KEYS.has(e.key)) return;
    if (!root.hasAttribute('data-kbd')) root.setAttribute('data-kbd', '');
  };
  const onPointer = () => {
    if (root.hasAttribute('data-kbd')) root.removeAttribute('data-kbd');
  };
  // Capture phase: a handler that stops propagation must not hide the modality.
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('pointerdown', onPointer, true);
  return () => {
    installed = false;
    doc.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('pointerdown', onPointer, true);
    root.removeAttribute('data-kbd');
  };
}
