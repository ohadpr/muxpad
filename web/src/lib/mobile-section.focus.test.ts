import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestSearchFocus, takeSearchFocus } from './mobile-section';

/**
 * Search reached by NAVIGATION (the chat's bar): the tap focuses a proxy so iOS
 * raises the keyboard inside the gesture, and the list hands focus to the real
 * input when it is on screen. See requestSearchFocus.
 */
describe('the search-focus handoff', () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const el of document.querySelectorAll('.mobile-search-focus-proxy')) el.remove();
    document.body.innerHTML = '';
  });

  it('focuses a proxy inside the tap, then hands focus to the real input', () => {
    requestSearchFocus();
    const proxy = document.activeElement as HTMLInputElement;
    expect(proxy.className).toBe('mobile-search-focus-proxy');
    // 16px or iOS zooms the page when it takes focus.
    expect(proxy.style.fontSize).toBe('16px');
    const input = document.createElement('input');
    document.body.append(input);
    expect(takeSearchFocus(input)).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(document.querySelector('.mobile-search-focus-proxy')).toBeNull();
  });

  it('answers one request once — arriving on search again later does not focus', () => {
    const input = document.createElement('input');
    document.body.append(input);
    expect(takeSearchFocus(input)).toBe(false);
    expect(document.activeElement).not.toBe(input);
  });

  it('cleans up a proxy whose list never arrived', () => {
    vi.useFakeTimers();
    requestSearchFocus();
    vi.advanceTimersByTime(1000);
    expect(document.querySelector('.mobile-search-focus-proxy')).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });
});
