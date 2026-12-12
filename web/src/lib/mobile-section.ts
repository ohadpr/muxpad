/**
 * WHICH SECTION THE PHONE'S LIST IS ON — one value, two renderers.
 *
 * The list (MobileChatList) is kept mounted while you are in a chat, so it
 * reads this ONCE at its first mount. The chat's own ribbon
 * (MobileChatSectionBar) is a different component, mounted on the chat. When
 * the ribbon only WROTE the key and navigated, the kept list opened on
 * whatever section it had been on before — tap Unread from inside a chat,
 * arrive at Home. Reproduced by an adversarial review.
 *
 * So the write notifies: whoever is already mounted follows it, and whoever
 * mounts later reads it. sessionStorage is what carries it across a reload of
 * the PWA; the listener set is what carries it across the two renderers. No
 * state lifted through AppLayout, and no prop drilled past the router.
 */
import type { ChatSection } from './chat-sections';
import { CHAT_SECTIONS } from './chat-sections';

const SECTION_KEY = 'muxpad.mobileSection.v1';

/** The tab you were on survives a reload of the PWA, not just a trip into a chat. */
export function readSection(): ChatSection {
  try {
    const raw = sessionStorage.getItem(SECTION_KEY);
    // Unread was a tab of its own and is now the top of Activity — a PWA
    // reloaded onto the old tab lands where those chats went.
    const v = raw === 'unread' ? 'activity' : raw;
    return (CHAT_SECTIONS as readonly string[]).includes(v ?? '') ? (v as ChatSection) : 'home';
  } catch {
    return 'home';
  }
}
const sectionListeners = new Set<(s: ChatSection) => void>();

export function writeSection(s: ChatSection): void {
  try {
    sessionStorage.setItem(SECTION_KEY, s);
  } catch {
    // private mode etc. — the in-memory state still holds for this session
  }
  for (const fn of sectionListeners) fn(s);
}

export function subscribeSection(fn: (s: ChatSection) => void): () => void {
  sectionListeners.add(fn);
  return () => {
    sectionListeners.delete(fn);
  };
}

// ─── SEARCH, ARRIVED AT BY NAVIGATION: FOCUS IT, AND KEEP THE KEYBOARD ─────
//
// "Clicking search in bottom bar should focus search input box and open
// keyboard." On the list itself that was already true (MobileChatList's pick
// flushes the section and focuses inside the tap). From a CHAT it was not: the
// chat's bar writes the section and walks history back to the list, and
// nothing on that path focused anything.
//
// Focusing on arrival is the easy half. The keyboard is the hard half: iOS
// raises it only for a focus() made INSIDE the user's gesture, and the list
// becomes visible only after the history walk lands (a popstate, a later
// task), while the input is under `display: none` until then — so it cannot
// be focused in the tap at all, and a focus() on arrival lands with no
// keyboard. (The list IS kept mounted while you are in a chat, but hidden;
// hidden is exactly what makes it unfocusable.)
//
// The way through is the standard handoff: inside the tap, focus a PROXY
// input that is focusable right now — this is the focus iOS raises the
// keyboard for — and when the real input is on screen, move focus to it. iOS
// keeps the keyboard up across an input-to-input focus move, gesture or not;
// what it refuses is raising one from nothing. The proxy is 16px type (any
// smaller and iOS zooms the page on focus), invisible, untabbable, and gone
// the moment it hands over — or after a second, blurred, if the list never
// arrives, so a failed navigation cannot strand an invisible focused field.

let proxy: HTMLInputElement | null = null;
let proxyTimer: ReturnType<typeof setTimeout> | null = null;

function dropProxy(): void {
  if (proxyTimer) clearTimeout(proxyTimer);
  proxyTimer = null;
  const p = proxy;
  proxy = null;
  if (!p) return;
  if (document.activeElement === p) p.blur();
  p.remove();
}

/**
 * Call INSIDE the tap that asks for search from somewhere the input is not on
 * screen. Holds the keyboard on a proxy until {@link takeSearchFocus}.
 */
export function requestSearchFocus(): void {
  dropProxy();
  const p = document.createElement('input');
  p.type = 'text';
  p.tabIndex = -1;
  p.setAttribute('aria-hidden', 'true');
  p.setAttribute('autocomplete', 'off');
  p.className = 'mobile-search-focus-proxy';
  p.style.cssText =
    'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;font-size:16px;pointer-events:none;';
  document.body.appendChild(p);
  proxy = p;
  try {
    p.focus({ preventScroll: true });
  } catch {
    p.focus();
  }
  proxyTimer = setTimeout(dropProxy, 1000);
}

/**
 * The list, once its search input is on screen: if a search focus was asked
 * for, focus `input` (taking the keyboard from the proxy) and return true.
 * One request is answered once — going Back onto search later does not
 * re-raise the keyboard.
 */
export function takeSearchFocus(input: HTMLInputElement | null): boolean {
  if (!proxy) return false;
  input?.focus();
  dropProxy();
  return true;
}
