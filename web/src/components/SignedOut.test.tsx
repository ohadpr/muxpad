import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, req } from '../api';
import { resetSignedOut, signedOutReason } from '../lib/signed-out';
import { SignedOut } from './SignedOut';

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * A team server that does not know who you are used to leave the cockpit on
 * "loading" forever, with the 401 already in hand. Now the refusal's own
 * explanation becomes a page.
 */
describe('signed out of a team server', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const answer = (status: number, body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { status })),
    );

  beforeEach(() => {
    resetSignedOut();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('says who you are (nobody), why, and what to do', async () => {
    act(() => root.render(<SignedOut />));
    expect(host.textContent).toBe('');
    answer(401, {
      error: {
        code: 'unauthenticated',
        mode: 'tailscale',
        claimed: null,
        message:
          'no Tailscale identity on this request: it reached muxpad without going through `tailscale serve`',
        hint: 'open muxpad at its tailnet https:// address',
      },
    });
    await act(async () => {
      await expect(req('/api/workspaces')).rejects.toBeInstanceOf(ApiError);
    });
    const text = host.textContent ?? '';
    expect(text).toContain('not signed in');
    expect(text).toContain('nobody');
    expect(text).toContain('without going through `tailscale serve`');
    expect(text).toContain('tailnet https://');
    expect(text).toContain('tailscale');
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('names the account the server saw when it refused a known one', async () => {
    act(() => root.render(<SignedOut />));
    answer(401, {
      error: { code: 'unauthenticated', claimed: 'eve@gmail.com', message: 'not admitted' },
    });
    await act(async () => {
      await req('/api/workspaces').catch(() => {});
    });
    expect(host.textContent).toContain('eve@gmail.com');
  });

  it('ignores other failures: a 403, or a 401 that is not the identity refusal', async () => {
    answer(403, { error: { code: 'forbidden', message: 'no' } });
    await req('/api/x').catch(() => {});
    answer(401, { error: { message: 'unauthorized' } });
    await req('/api/x').catch(() => {});
    expect(signedOutReason()).toBeNull();
  });
});
