import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * A THEMED EMBED IS A GUEST: the host's theme paints the document and the
 * install's own theme — stored or pushed — does not. Outside an embed the
 * param does nothing. settings.ts latches the url at module load, so each
 * case loads a fresh module under its own url.
 */
async function load(search: string) {
  window.history.replaceState(null, '', `/w/ws/t/chat${search}`);
  vi.resetModules();
  return import('./settings');
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
  vi.resetModules();
});

describe('the guest theme', () => {
  it('?embed=1&theme=riso paints riso and ignores the install theme and its pushes', async () => {
    const s = await load('?embed=1&theme=riso');
    expect(document.documentElement.dataset.theme).toBe('riso');
    s.setServerTheme('dracula'); // the install's stored value, or a live push
    expect(document.documentElement.dataset.theme).toBe('riso');
    expect(s.themeInForce(s.getSettings())).toBe('riso');
  });

  it('without embed=1 the param does nothing: the install theme paints', async () => {
    const s = await load('?theme=riso');
    expect(s.getGuestTheme()).toBeNull();
    s.setServerTheme('memphis');
    expect(document.documentElement.dataset.theme).toBe('memphis');
  });

  it('an unknown theme is ignored, not half-applied', async () => {
    const s = await load('?embed=1&theme=nonsense');
    expect(s.getGuestTheme()).toBeNull();
    s.setServerTheme('acme');
    expect(document.documentElement.dataset.theme).toBe('acme');
  });
});
