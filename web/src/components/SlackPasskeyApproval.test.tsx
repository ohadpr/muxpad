import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { passkeyAPI, passkeyCeremony } from '../lib/slack-passkey';
import { SlackPasskeyApproval } from './SlackPasskeyApproval';
import { SlackPasskeySettings } from './SlackPasskeySettings';
vi.mock('../lib/slack-passkey', () => ({ passkeyAPI: vi.fn(), passkeyCeremony: vi.fn() }));
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const request = {
  id: 'request-a',
  fingerprint: 'immutable-a',
  action: 'slack.post',
  teamID: 'T1',
  state: 'pending',
  expires: Date.now() + 300000,
  payload: { channel: 'C123', text: '<img src=x onerror=evil()>', metadata: { keep: 'exact' } },
};
let pending: (typeof request)[];
let result: Record<string, unknown>;
let modeStatus: Record<string, unknown>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function () {
        this.open = true;
        this.dataset.openedWith = 'modal';
      },
    },
    // NON-MODAL open. jsdom implements neither, and the card now uses
    // `show()` while the passkey is being engaged: the same element, out of
    // the top layer, so a password manager's overlay paints above it.
    show: {
      configurable: true,
      value: function () {
        this.open = true;
        this.dataset.openedWith = 'non-modal';
      },
    },
    close: {
      configurable: true,
      value: function () {
        this.open = false;
      },
    },
  });
  pending = [request];
  result = { ...request, state: 'complete' };
  modeStatus = {
    mode: 'passkey-inline',
    registered: true,
    serverNow: Date.now(),
    sessionExpires: Date.now() + 86400000,
    grants: [],
  };
  vi.mocked(passkeyAPI).mockImplementation(async (path) => {
    if (path.startsWith('pending?'))
      return { pane: 'pane-a', requests: pending, more: false, status: modeStatus };
    if (path === 'options' || path === 'management-options')
      return { ceremonyID: 'one-use', options: { challenge: 'public' } };
    if (path === 'decision') {
      pending = [];
      return result;
    }
    if (path === 'registration-options') return { challenge: 'register' };
    if (path === 'registration-verify')
      return {
        registered: false,
        candidate: {
          candidateID: 'candidate',
          credentialID: 'signed',
          fingerprint: 'keyhash',
          rpID: window.location.hostname,
          origin: window.location.origin,
          generation: 'generation',
        },
      };
    return modeStatus;
  });
  vi.mocked(passkeyCeremony).mockImplementation(async (_raw, registration) => ({
    id: 'signed',
    rawId: 'signed',
    type: 'public-key',
    response: {},
    clientExtensionResults: {},
    ...(registration ? { localKeyFingerprint: 'keyhash' } : {}),
  }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
const render = () => act(async () => root.render(<SlackPasskeyApproval paneId="pane-a" />));
const click = async (text: string) =>
  act(async () => {
    [...host.querySelectorAll('button')].find((b) => b.textContent === text)!.click();
  });
it('opens automatically only when mounted by active pane, discloses exact payload, asks passkey only on gesture and closes after matching confirmed empty snapshot', async () => {
  await render();
  const dialog = host.querySelector('dialog')!;
  expect(dialog.open).toBe(true);
  expect(host.textContent).toContain(request.payload.text);
  expect(host.textContent).toContain('metadata');
  expect(host.textContent).toContain('exact');
  expect(host.querySelector('img')).toBeNull();
  expect(passkeyCeremony).not.toHaveBeenCalled();
  await click('Approve with passkey');
  expect(passkeyCeremony).toHaveBeenCalledTimes(1);
  expect(passkeyAPI).toHaveBeenCalledWith('options', {
    id: request.id,
    fingerprint: request.fingerprint,
    decision: 'approve',
    duration: 'once',
  });
  expect(dialog.open).toBe(false);
});
it('timed selection visibly discloses ALL agents/read/search/send/delete and binds literal scope; next queued request remains open and resets once', async () => {
  await render();
  const select = host.querySelector('select')!;
  await act(async () => {
    select.value = '1h';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(host.textContent).toContain('All agents can read, search, send, edit, delete');
  // The scope sentence is additional to the request, never instead of it.
  expect(host.querySelector('.slack-passkey-payload')!.textContent).toBe(request.payload.text);
  const next = {
    ...request,
    id: 'request-b',
    fingerprint: 'immutable-b',
    payload: { ...request.payload, text: 'next action' },
  };
  vi.mocked(passkeyAPI).mockImplementation(async (path) =>
    path === 'options'
      ? { ceremonyID: 'one-use', options: {} }
      : path === 'decision'
        ? result
        : { pane: 'pane-a', requests: [next], more: false, status: modeStatus },
  );
  await click('Approve with passkey');
  expect(passkeyAPI).toHaveBeenCalledWith(
    'options',
    expect.objectContaining({ duration: '1h', scope: 'slack-team-all-v2' }),
  );
  expect(host.querySelector('dialog')!.open).toBe(true);
  expect(host.textContent).toContain('next action');
  expect(host.querySelector('select')!.value).toBe('once');
});
it.each([
  { state: 'failed' },
  { state: 'expired' },
  { state: 'complete', grantWarning: 'expired owner' },
])('confirmed terminal outcome closes and never retries: %j', async (outcome) => {
  result = { ...result, ...outcome };
  await render();
  await click('Approve with passkey');
  expect(host.querySelector('dialog')!.open).toBe(false);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4000);
  });
  expect(vi.mocked(passkeyAPI).mock.calls.filter(([p]) => p === 'decision')).toHaveLength(1);
});

/**
 * ── THE BANNER SAYS ONLY WHAT THE CARD CANNOT ───────────────────────────
 *
 * Every act lands a card in the chat carrying its own outcome, injected at
 * the BOTTOM of the log — the few pixels directly above this banner. So a
 * failure was told twice, a centimetre apart, in two wordings, and the
 * banner was the worse one: it names no action, gives no reason, and has to
 * be dismissed by hand. Reported as "I don't know if these are real errors…
 * there's a card above about the connection attempt that also shows failure,
 * I don't need this."
 *
 * A grantWarning WAS why the banner still existed: nothing wrote it to the
 * card, so dropping it would have lost the only statement that the duration
 * you picked did not take effect. `detailFor` carries it now
 * (server/src/slack-actions.ts), so the exception is gone and so is the
 * banner — "too many boxes talking about approvals, no need for the thing
 * above the composer".
 */
it.each([{ state: 'failed' }, { state: 'expired' }])(
  'says nothing the card already says: %j',
  async (outcome) => {
    result = { ...result, ...outcome };
    await render();
    await click('Approve with passkey');
    expect(host.querySelector('output.slack-passkey-inline')?.textContent ?? '').toBe('');
  },
);

it('says nothing for a duration that did not take either — the card carries it now', async () => {
  // The last case that kept the banner. The statement is not lost: the card's
  // detail reads "the duration you chose did not take, so this will ask
  // again" — see detailFor in server/src/slack-actions.ts.
  result = { ...result, state: 'complete', grantWarning: 'expired owner' };
  await render();
  await click('Approve with passkey');
  expect(host.querySelector('output.slack-passkey-inline')?.textContent ?? '').toBe('');
});
it('mismatched outcome is shown in the dialog and never resubmits a decision', async () => {
  const api = vi.mocked(passkeyAPI).getMockImplementation()!;
  vi.mocked(passkeyAPI).mockImplementation(async (path, body) => {
    if (path === 'decision') return { ...result, id: 'other-request' };
    return api(path, body);
  });
  await render();
  await click('Approve with passkey');
  expect(host.querySelector('dialog')!.open).toBe(true);
  expect(host.querySelector('dialog')!.textContent).toContain('Mismatched decision');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4000);
  });
  expect(vi.mocked(passkeyAPI).mock.calls.filter(([p]) => p === 'decision')).toHaveLength(1);
});
it('confirmed terminal result closes even when subsequent pending refresh fails', async () => {
  const api = vi.mocked(passkeyAPI).getMockImplementation()!;
  let decided = false;
  vi.mocked(passkeyAPI).mockImplementation(async (path, body) => {
    if (decided && path.startsWith('pending?')) throw Error('network');
    const value = await api(path, body);
    if (path === 'decision') decided = true;
    return value;
  });
  await render();
  await click('Approve with passkey');
  expect(host.querySelector('dialog')!.open).toBe(false);
  expect(host.textContent).not.toContain('network');
});
it('a fresh empty pending snapshot retires a request completed elsewhere', async () => {
  await render();
  pending = [];
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(host.querySelector('dialog')!.open).toBe(false);
  expect(passkeyCeremony).not.toHaveBeenCalled();
});
it('Deny is signed reject/once, not mere dismiss', async () => {
  result = { ...request, state: 'rejected' };
  await render();
  await click('Deny');
  expect(passkeyAPI).toHaveBeenCalledWith(
    'options',
    expect.objectContaining({ decision: 'reject', duration: 'once' }),
  );
  expect(passkeyCeremony).toHaveBeenCalledTimes(1);
  expect(host.querySelector('dialog')!.open).toBe(false);
});
it('unmount while browser prompt waits cannot submit a late decision', async () => {
  let release!: (v: Awaited<ReturnType<typeof passkeyCeremony>>) => void;
  vi.mocked(passkeyCeremony).mockImplementation(
    () =>
      new Promise((r) => {
        release = r;
      }),
  );
  await render();
  await click('Approve with passkey');
  await act(async () => root.render(<div />));
  release({
    id: 'signed',
    rawId: 'signed',
    type: 'public-key',
    response: {},
    clientExtensionResults: {},
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(vi.mocked(passkeyAPI).mock.calls.some(([p]) => p === 'decision')).toBe(false);
});
it('Settings creates only pending candidate and exposes exact confirmation; never calls admin or claims authority', async () => {
  modeStatus = { mode: 'passkey-inline', registered: false };
  await act(async () => root.render(<SlackPasskeySettings />));
  const input = host.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      'one-use-code',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Create passkey');
  expect(passkeyCeremony).toHaveBeenCalledWith({ challenge: 'register' }, true);
  expect(host.textContent).toContain('not active');
  expect(host.textContent).toContain('keyhash');
  expect(
    vi.mocked(passkeyAPI).mock.calls.some(([p]) => p.includes('confirm') || p.includes('admin')),
  ).toBe(false);
});

it('an uncertain decision is shown in the dialog, closes without a bar, and is never retried', async () => {
  const api = vi.mocked(passkeyAPI).getMockImplementation()!;
  vi.mocked(passkeyAPI).mockImplementation(async (path, body) => {
    if (path === 'decision') throw Error('Connection lost');
    return api(path, body);
  });
  await render();
  await click('Approve with passkey');
  // Signing closed the dialog; the failure brings it back to say so.
  expect(host.querySelector('dialog')!.open).toBe(true);
  expect(host.querySelector('dialog')!.textContent).toContain('Connection lost');
  await click('Close');
  expect(host.querySelector('dialog')!.open).toBe(false);
  // No bar above the composer — "never show them".
  expect(host.querySelector('.slack-passkey-inline')).toBeNull();
  expect(vi.mocked(passkeyAPI).mock.calls.filter(([p]) => p === 'decision')).toHaveLength(1);
});

it('never offers an unverified candidate from relay status as trusted root confirmation', async () => {
  modeStatus = {
    mode: 'passkey-inline',
    registered: false,
    candidate: { candidateID: 'rogue', credentialID: 'signed', fingerprint: 'untrusted' },
  };
  await act(async () => root.render(<SlackPasskeySettings />));
  expect(host.textContent).toContain('Unverified relay status');
  expect(host.textContent).not.toContain('Copy setup confirmation');
  expect(passkeyCeremony).not.toHaveBeenCalled();
});
it('rejects enrollment key substitution even when relay uses same credential ID', async () => {
  modeStatus = { mode: 'passkey-inline', registered: false };
  vi.mocked(passkeyCeremony).mockResolvedValue({
    id: 'signed',
    rawId: 'signed',
    type: 'public-key',
    response: {},
    clientExtensionResults: {},
    localKeyFingerprint: 'DIFFERENT',
  });
  await act(async () => root.render(<SlackPasskeySettings />));
  const input = host.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'code');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Create passkey');
  expect(host.textContent).toContain('No approval authority');
  expect(host.textContent).not.toContain('Copy setup confirmation');
});

it('discards an older poll throughout timed options and signing without changing displayed intent', async () => {
  type Pending = {
    pane: string;
    requests: typeof pending;
    more: boolean;
    status: typeof modeStatus;
  };
  let releasePoll!: (v: Pending) => void;
  let releaseOptions!: (v: Record<string, unknown>) => void;
  let polls = 0;
  vi.mocked(passkeyAPI).mockImplementation(async (path) => {
    if (path.startsWith('pending?')) {
      if (++polls === 1)
        return { pane: 'pane-a', requests: [request], more: false, status: modeStatus };
      return new Promise<Pending>((resolve) => {
        releasePoll = resolve;
      });
    }
    if (path === 'options')
      return new Promise((resolve) => {
        releaseOptions = resolve;
      });
    if (path === 'decision') return { ...request, state: 'failed' };
    return modeStatus;
  });
  await render();
  await act(async () => {
    const select = host.querySelector('select')!;
    select.value = '1h';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(2000);
  });
  await click('Approve with passkey');
  await act(async () =>
    releasePoll({
      pane: 'pane-a',
      requests: [
        {
          ...request,
          id: 'request-b',
          payload: { ...request.payload, text: 'DIFFERENT REQUEST B' },
        },
      ],
      more: false,
      status: modeStatus,
    }),
  );
  expect(host.textContent).toContain(request.payload.text);
  expect(host.textContent).not.toContain('DIFFERENT REQUEST B');
  expect(host.querySelector('select')!.value).toBe('1h');
  await act(async () => releaseOptions({ ceremonyID: 'one-use', options: {} }));
  expect(passkeyCeremony).toHaveBeenCalledWith(
    expect.anything(),
    false,
    expect.objectContaining({ requestID: request.id, duration: '1h', payload: request.payload }),
    // The abort signal behind the card's Cancel, added when the card began
    // staying on screen through the ceremony.
    expect.anything(),
  );
  expect(host.querySelector('dialog')!.open).toBe(false);
});

it('leads with the ask and shows the whole payload without a disclosure', async () => {
  await render();
  // The heading is the VERB with its object, not "muxpad wants to access X".
  expect(host.querySelector('h2')!.textContent).toBe('Post to C123');
  expect(host.querySelector('.slack-passkey-qualifier')!.textContent).toBe('as you, prefixed 🤖');
  // The text being posted is the payload block, rendered as text — the
  // fixture is a stored-XSS probe and must never become markup.
  const payload = host.querySelector('.slack-passkey-payload')!;
  expect(payload.textContent).toBe(request.payload.text);
  expect(payload.querySelector('img')).toBeNull();
  // Nothing hides: a security prompt that conceals part of the request is
  // asking for approval of something it did not show.
  expect(host.querySelector('details')).toBeNull();
  const rest = [...host.querySelectorAll('.slack-passkey-rest dt')].map((d) => d.textContent);
  // The workspace id rides with the other details rather than in the origin
  // line, where it was one fact too many for a 0.75rem row.
  expect(rest).toEqual(['channel', 'metadata', 'workspace']);
  expect(host.querySelector('.slack-passkey-rest')!.textContent).toContain('"keep":"exact"');
  // The ask names the SECOND STEP. "i click approve i think i'm done and then
  // the passkey thing opens, it's a bit disorienting" — so the button says
  // what pressing it starts, and this pins that it keeps saying so.
  expect([...host.querySelectorAll('dialog button')].map((b) => b.textContent)).toEqual([
    'Deny',
    'Approve with passkey',
  ]);
  expect(host.textContent).not.toContain('Choose 1Password');
});

it('puts the mark that says what is read beside the verb, and the Slack workspace with who asked', async () => {
  pending = [
    {
      ...request,
      action: 'msgvault.stats',
      payload: {},
      origin: 'local',
    } as unknown as typeof request,
  ];
  await render();
  expect(host.querySelector('h2')!.textContent).toBe('Count your mail, calendar and contacts');
  // stats is the one verb that spans the archive — and it must say the
  // totals are not content, or three lit marks read worse than the truth.
  expect(
    [...host.querySelectorAll('.slack-passkey-mark svg')].map((s) => s.getAttribute('aria-label')),
  ).toEqual(['Mail', 'Calendar', 'Contacts']);
  expect(host.textContent).toContain('counts only — no message content');
  // No Slack mark and no Slack team id anywhere on an archive request.
  expect(host.querySelector('dialog')!.textContent).not.toContain('T1');
  expect(host.querySelector('.slack-passkey-head')!.innerHTML).not.toContain('36c5f0');
});

/**
 * ── THE GAP BETWEEN APPROVE AND THE PASSKEY PROMPT ──────────────────────
 *
 * "i click approve i think i'm done and then the passkey thing opens its a
 * bit disorienting."
 *
 * The dialog closing BEFORE the ceremony is not the bug and must not be
 * undone: an extension password manager draws as ordinary DOM, lands under
 * the dialog's backdrop and cannot be clicked ("the 1password one somehow
 * pops up before the modal and shows underneath the darkened view area so i
 * can't click it"). What was missing is that the screen said nothing in
 * between, so Approve looked like the end rather than the middle.
 *
 * Both halves are pinned here, including the one that must NOT change.
 */
it('keeps the CARD on screen while the passkey runs — disabled, out of the top layer, cancellable', async () => {
  let release!: (value: unknown) => void;
  vi.mocked(passkeyCeremony).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }) as never,
  );
  await render();
  await click('Approve with passkey');

  // WHAT THE OWNER ASKED FOR: "i want the original modal to remain, for the
  // buttons to become disabled or something while the passkey is being
  // engaged except for an ability to close that modal and cancel the
  // operation." An earlier attempt closed the card and drew a small "Confirm
  // with your passkey" panel instead, which is what he was rejecting.
  const card = host.querySelector('dialog') as HTMLDialogElement;
  expect(card.open, 'the card the person was reading must still be there').toBe(true);
  expect(card.textContent).toContain('Post to C123');

  // THE CONSTRAINT THAT MUST SURVIVE: it is open NON-MODALLY. A
  // `showModal()` dialog sits in the top layer and paints above a password
  // manager's injected overlay — the bug where 1Password was visible and
  // unclickable. `show()` leaves the picker on top.
  const buttons = [...host.querySelectorAll('button')];
  const approve = buttons.find((b) => /Confirming|Approve/.test(b.textContent ?? ''));
  const deny = buttons.find((b) => b.textContent === 'Deny');
  expect(approve?.disabled, 'both decisions are disabled mid-ceremony').toBe(true);
  expect(deny?.disabled).toBe(true);

  // …and the way out stays live, or a picker that never appears is a trap.
  const cancel = buttons.find((b) => b.textContent === 'Cancel');
  expect(cancel, 'a disabled card with no exit is a trap').toBeTruthy();
  expect(cancel?.disabled).toBe(false);

  await act(async () => {
    release({ id: 'cred', response: {} });
  });
});

it('says nothing extra when a passkey is CANCELLED — the dialog comes back instead', async () => {
  vi.mocked(passkeyCeremony).mockRejectedValueOnce(
    Object.assign(Error('cancelled'), { name: 'NotAllowedError' }),
  );
  await render();
  await click('Approve with passkey');
  expect(host.querySelector('dialog')!.open).toBe(true);
  expect(host.querySelector('.slack-passkey-waiting')).toBeNull();
});

it('closes immediately after passkey returns while single signed submission is still pending', async () => {
  const api = vi.mocked(passkeyAPI).getMockImplementation()!;
  let finish!: (value: Record<string, unknown>) => void;
  vi.mocked(passkeyAPI).mockImplementation(async (path, body) => {
    if (path === 'decision')
      return new Promise((resolve) => {
        finish = resolve;
      });
    return api(path, body);
  });
  await render();
  await click('Approve with passkey');
  expect(host.querySelector('dialog')!.open).toBe(false);
  // Nothing pinned above the composer while it finishes.
  expect(host.querySelector('.slack-passkey-inline')).toBeNull();
  expect(vi.mocked(passkeyAPI).mock.calls.filter(([path]) => path === 'decision')).toHaveLength(1);
  await act(async () => {
    pending = [];
    finish(result);
  });
  expect(host.querySelector('dialog')!.open).toBe(false);
  expect(host.querySelector('.slack-passkey-inline')).toBeNull();
});
it('uncertain submission after passkey reopens the dialog with the error and never resends', async () => {
  const api = vi.mocked(passkeyAPI).getMockImplementation()!;
  vi.mocked(passkeyAPI).mockImplementation(async (path, body) => {
    if (path === 'decision') throw Error('Approval submission unavailable');
    return api(path, body);
  });
  await render();
  await click('Approve with passkey');
  expect(host.querySelector('.slack-passkey-inline')).toBeNull();
  expect(host.querySelector('dialog')!.textContent).toContain('Approval submission unavailable');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4000);
  });
  expect(vi.mocked(passkeyAPI).mock.calls.filter(([path]) => path === 'decision')).toHaveLength(1);
});

it('offers same-chat secure navigation for an HTTP origin error without signing or submitting', async () => {
  vi.mocked(passkeyCeremony).mockRejectedValue(
    Object.assign(Error('Open secure muxpad'), {
      secureURL: 'https://muxpad.test/w/work/t/chat?pane=p',
    }),
  );
  await render();
  await act(async () => {
    const select = host.querySelector('select')!;
    select.value = 'until-revoked';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click('Approve with passkey');
  // Same chat — and the duration the owner picked rides along, keyed to
  // this request, so the reload does not drop it back to "This request".
  const href = new URL(host.querySelector('a')!.getAttribute('href')!);
  expect(href.origin + href.pathname).toBe('https://muxpad.test/w/work/t/chat');
  expect(href.searchParams.get('pane')).toBe('p');
  expect(href.searchParams.get('muxpad-approve')).toBe(`${request.id}:until-revoked`);
  expect(vi.mocked(passkeyAPI).mock.calls.some(([path]) => path === 'decision')).toBe(false);
});
it('arriving at the secure address keeps the duration that was picked', async () => {
  window.history.replaceState(null, '', `/chat?muxpad-approve=${request.id}:until-revoked`);
  await render();
  expect((host.querySelector('select') as HTMLSelectElement).value).toBe('until-revoked');
  expect(host.textContent).toContain('Tap Approve to confirm with your passkey');
  // Read once, then gone — a later request must not inherit it.
  expect(window.location.search).not.toContain('muxpad-approve');
  window.history.replaceState(null, '', '/');
});
it('a carried duration for a different request is ignored', async () => {
  window.history.replaceState(null, '', '/chat?muxpad-approve=someone-else:until-revoked');
  await render();
  expect((host.querySelector('select') as HTMLSelectElement).value).toBe('once');
  window.history.replaceState(null, '', '/');
});
it('Settings diagnostic uses its own pending scope and the same signed, auto-closing approval', async () => {
  const diagnosticID = '11111111-1111-4111-8111-111111111111';
  const pane = `setup-${diagnosticID}`;
  const diagnostic = { ...request, action: 'slack.channels', payload: {} };
  let waiting = true;
  vi.mocked(passkeyAPI).mockImplementation(async (path) => {
    if (path === `../setup/test/${diagnosticID}/pending`)
      return { pane, requests: waiting ? [diagnostic] : [], more: false, status: modeStatus };
    if (path === 'options') return { ceremonyID: 'c', options: { challenge: 'public' } };
    if (path === 'decision') {
      waiting = false;
      return { ...diagnostic, state: 'complete' };
    }
    return modeStatus;
  });
  await act(async () =>
    root.render(<SlackPasskeyApproval paneId={pane} diagnosticID={diagnosticID} />),
  );
  expect(host.querySelector('dialog')?.open).toBe(true);
  expect(passkeyCeremony).not.toHaveBeenCalled();
  await click('Approve with passkey');
  expect(host.querySelector('dialog')?.open).toBe(false);
  expect(passkeyCeremony).toHaveBeenCalledWith(
    expect.anything(),
    false,
    expect.objectContaining({
      action: 'slack.channels',
      payload: {},
      requestID: request.id,
      decision: 'approve',
      duration: 'once',
    }),
    expect.anything(),
  );
  expect(vi.mocked(passkeyAPI).mock.calls.some(([p]) => p.startsWith('pending?pane='))).toBe(false);
});

it('Deny closes before authentication and stays closed when authentication is cancelled', async () => {
  let cancel!: (reason: Error) => void;
  vi.mocked(passkeyCeremony).mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        cancel = reject;
      }),
  );
  await render();
  await click('Deny');
  expect(host.querySelector('dialog')!.open).toBe(false);
  await act(async () => {
    cancel(new Error('Confirmation cancelled'));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4000);
  });
  expect(host.querySelector('dialog')!.open).toBe(false);
  expect(vi.mocked(passkeyAPI).mock.calls.some(([path]) => path === 'decision')).toBe(false);
});
it('confirmed Deny never reopens the same request from a stale pending snapshot', async () => {
  const api = vi.mocked(passkeyAPI).getMockImplementation()!;
  vi.mocked(passkeyAPI).mockImplementation(async (path, body) => {
    if (path === 'decision') return { ...request, state: 'rejected' };
    return api(path, body);
  });
  await render();
  await click('Deny');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
  });
  expect(host.querySelector('dialog')!.open).toBe(false);
  expect(passkeyCeremony).toHaveBeenCalledTimes(1);
});

it('offers an approval that lasts until revoked, and says what that actually means', async () => {
  await render();
  const options = [...host.querySelectorAll('option')].map((o) => (o as HTMLOptionElement).value);
  expect(options).toEqual(['once', '10m', '1h', '1d', 'until-revoked']);
  await act(async () => {
    const select = host.querySelector('select')!;
    select.value = 'until-revoked';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // NOT "forever". Broker grants live in memory and cannot outlive the
  // session that minted them, so the dialog must not promise persistence it
  // does not have.
  expect(host.textContent).not.toMatch(/forever/i);
  // Durable now: the broker writes this one to disk and restores it, so the
  // dialog stops promising less than it delivers (broker/durable-grant.test.mjs).
  expect(host.textContent).toContain('Until you revoke it in Settings');
});

it('never argues with itself about whether the asking machine is verified', async () => {
  // The first proven request from the VM showed a full duration menu under a
  // line reading "unverified, so approve-once only". The caveat belonged to a
  // world where no remote machine could prove anything; the broker's own
  // verdict is the only thing that knows.
  pending = [{ ...request, origin: 'trayo', timedAllowed: true } as unknown as typeof request];
  await render();
  expect(host.textContent).toContain('asked by');
  expect(host.textContent).not.toContain('unverified');
  expect(host.textContent).toContain('verified');
  expect(host.querySelector('select')).toBeTruthy();
});

it('still says approve-once when the broker refuses a duration', async () => {
  pending = [
    {
      ...request,
      origin: 'trayo',
      timedAllowed: false,
      timedRefusedReason: 'did not prove it',
    } as unknown as typeof request,
  ];
  await render();
  expect(host.textContent).toContain('unverified, so approve-once only');
  // …and the control that would contradict it is not there at all.
  expect(host.querySelector('select')).toBeNull();
});

it('lets a stuck approval be put down, and does not put it straight back', async () => {
  // Closing used to leave a bar above the composer with no exit. Now closing
  // IS putting it down: no bar, and the poll does not reopen the card.
  vi.mocked(passkeyCeremony).mockRejectedValue(
    Object.assign(Error('The operation either timed out or was not allowed. See: https://…'), {
      name: 'NotAllowedError',
    }),
  );
  await render();
  await click('Approve with passkey');
  expect(host.querySelector('dialog')!.open).toBe(true);
  // The implementer-facing WebAuthn string never reaches the person.
  expect(host.querySelector('dialog')!.textContent).not.toContain('w3.org');
  expect(host.querySelector('dialog')!.textContent).toContain('cancelled or timed out');
  await click('Close');
  expect(host.querySelector('.slack-passkey-inline')).toBeNull();
  expect(host.querySelector('dialog')!.open).toBe(false);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
  });
  expect(host.querySelector('.slack-passkey-inline')).toBeNull();
  expect(host.querySelector('dialog')!.open).toBe(false);
});

it('dismissing decides nothing — no decision is ever sent', async () => {
  vi.mocked(passkeyCeremony).mockRejectedValue(
    Object.assign(Error('cancelled'), { name: 'NotAllowedError' }),
  );
  await render();
  await click('Approve with passkey');
  const before = vi.mocked(passkeyAPI).mock.calls.filter(([p]) => p === 'decision').length;
  await click('Close');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
  });
  // Walking away is not "deny": the request stays pending at the broker and
  // expires on its own. Saying no is a decision, and a decision is signed.
  expect(vi.mocked(passkeyAPI).mock.calls.filter(([p]) => p === 'decision')).toHaveLength(before);
});

/**
 * AN EXPIRED REQUEST NEVER REACHES THE PLATFORM PROMPT.
 *
 * A broker request lives five minutes. The dialog stayed live past that:
 * Approve started a WebAuthn ceremony, the broker refused the stale intent,
 * and on a phone it surfaced as the system's own "Unable to use passkey —
 * This passkey could not be used to sign in". The reasonable conclusion was
 * that the passkey was broken. It was not; the request had expired.
 */
it('an expired request cannot be approved, and says why', async () => {
  pending = [{ ...request, expires: Date.now() - 1000 }];
  await render();
  const approve = [...host.querySelectorAll('dialog button')].find((b) =>
    /Approve|Expired/.test(b.textContent ?? ''),
  ) as HTMLButtonElement;
  // The control stops looking ready…
  expect(approve.textContent).toBe('Expired');
  expect(approve.disabled).toBe(true);
  // …and pressing it anyway reaches no platform prompt.
  await act(async () => approve.click());
  expect(vi.mocked(passkeyCeremony)).not.toHaveBeenCalled();
  expect(vi.mocked(passkeyAPI).mock.calls.filter(([p]) => p === 'options')).toHaveLength(0);
  // The poll explains it in the words a person needs.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2500);
  });
  expect(host.textContent).toMatch(/expired/i);
});

it('the guard is in `decide` too, not only on the button', () => {
  // The button is the primary defence; this is the race — a tap already in
  // flight when expiry crosses must not reach the ceremony either. Asserted
  // on the source, the way this suite already pins rules that have no
  // reachable behaviour from outside.
  const src = readFileSync(join(import.meta.dirname, 'SlackPasskeyApproval.tsx'), 'utf8');
  const decide = src.slice(src.indexOf('const decide = async'));
  expect(decide.slice(0, 1400)).toMatch(/request\.expires <= Date\.now\(\)/);
});

it('a LIVE request is untouched — the guard is about expiry, not about writes', async () => {
  await render();
  await click('Approve with passkey');
  expect(vi.mocked(passkeyCeremony)).toHaveBeenCalled();
});

/**
 * THE DIALOG MUST NOT MOVE ITS BUTTONS WHILE YOU ARE DECIDING.
 *
 * Reported from a real approval: choosing a duration made four lines of scope
 * copy appear and pushed Deny and Approve down the dialog, under a cursor
 * already travelling towards a button. That is how a dialog collects a click
 * nobody meant — and this one signs a passkey ceremony with it.
 *
 * jsdom does not lay out, so height cannot be asserted here. What CAN be
 * asserted is the property the fix rests on, and it is the one that would be
 * undone by a careless edit: every variant is present in the DOM at every
 * moment, so the browser sizes the slot to the tallest once and never resizes
 * it. A variant rendered only when selected is the bug, whatever it looks
 * like.
 */
it('keeps every scope variant mounted, so choosing a duration cannot move the buttons', async () => {
  await render();
  const slot = () => host.querySelector('.slack-passkey-scope-slot')!;
  const variants = () => [...slot().querySelectorAll('.slack-passkey-scope')];
  const shown = () => variants().filter((p) => p.getAttribute('data-shown') === 'true');

  // Three answers — once, a period, until revoked — present before anything
  // is chosen, which is the moment the old markup rendered none of them.
  expect(variants()).toHaveLength(3);
  expect(shown()).toHaveLength(1);
  expect(shown()[0]?.textContent).toContain('This call only');

  const pick = async (value: string) => {
    await act(async () => {
      const select = host.querySelector('select')!;
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };

  for (const [value, needle] of [
    ['1d', 'Ends after the selected time'],
    ['until-revoked', 'Until you revoke it'],
    ['10m', 'Ends after the selected time'],
    ['once', 'Nothing is remembered'],
  ] as const) {
    await pick(value);
    // The count never changes — only which one is visible.
    expect(variants(), value).toHaveLength(3);
    expect(shown(), value).toHaveLength(1);
    expect(shown()[0]?.textContent, value).toContain(needle);
    // …and the hidden ones are hidden from assistive tech too, so a screen
    // reader hears one sentence rather than three contradictory ones.
    for (const p of variants())
      expect(p.getAttribute('aria-hidden'), value).toBe(
        p.getAttribute('data-shown') === 'true' ? 'false' : 'true',
      );
  }
});

/**
 * WHAT A DURATION BUYS IS DIFFERENT PER CAPABILITY, AND THE DIALOG SAYS SO.
 *
 * This used to be asserted by matching the component's source for a ternary,
 * which pinned the arrangement rather than the promise and broke the moment
 * the copy moved into a helper. What actually matters is what a person reads
 * before they approve, so read it.
 *
 * The msgvault sentence is the owner-facing half of `timedReadOnly` in the
 * broker: a duration covers reading, drafting is approved on its own every
 * time, and nothing here can send. If the dialog and the broker ever stop
 * agreeing, the dialog is the one telling somebody a falsehood.
 */
it('promises mail things for mail and Slack things for Slack', async () => {
  const shown = () =>
    [...host.querySelectorAll('.slack-passkey-scope')].find(
      (p) => p.getAttribute('data-shown') === 'true',
    )?.textContent ?? '';
  const pickADuration = async () => {
    await act(async () => {
      const select = host.querySelector('select')!;
      select.value = '1h';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };

  pending = [
    {
      ...request,
      action: 'msgvault.search',
      payload: { query: 'dinner' },
    } as unknown as typeof request,
  ];
  await render();
  await pickADuration();
  // A duration covers the draft verbs too — timedReadOnly is false for
  // msgvault and timedGrants is unset — so the dialog says so, in one line.
  expect(shown()).toContain('read your mail and write drafts without asking');
  expect(shown()).toContain('Nothing can be sent');
  // The Slack sentence must not appear on an archive request.
  expect(shown()).not.toContain('Slack workspace');
});

/**
 * ── THE PASSKEY PICKER IS PAGE DOM, AND THIS DIALOG IS NOT ────────────────
 *
 * `showModal()` puts the card in the TOP LAYER, which paints above every
 * stacking context on the page. A password manager's picker (1Password,
 * Dashlane) is an injected overlay in ordinary DOM, so it rendered UNDER the
 * darkened backdrop — visible, and impossible to click. No z-index can fix
 * that; the dialog has to leave the top layer while the ceremony runs.
 */
it('is OUT OF THE TOP LAYER before the native ceremony, though still on screen', async () => {
  // The invariant is not "closed" — the owner wants the card to stay — it is
  // "not modal". A `showModal()` dialog is in the top layer and paints above
  // a password manager's injected overlay, which is the bug where
  // 1Password's picker was visible and unclickable. `show()` is the same
  // element in ordinary flow, so the picker stays on top of it.
  let duringCeremony: { open: boolean; openedWith: string | undefined } | null = null;
  vi.mocked(passkeyCeremony).mockImplementation(async () => {
    const d = host.querySelector('dialog') as HTMLDialogElement | null;
    duringCeremony = { open: d?.open ?? false, openedWith: d?.dataset.openedWith };
    return { id: 'cred' } as never;
  });
  await render();
  await click('Approve with passkey');
  expect(duringCeremony!.open, 'the card the person was reading must stay').toBe(true);
  expect(duringCeremony!.openedWith, 'the picker would be under the backdrop').toBe('non-modal');
});

it('brings the card back when an APPROVAL ceremony is cancelled', async () => {
  // Closing early must not also delete the thing being decided: before this,
  // the dialog stayed open through the ceremony, so a cancel left it there.
  vi.mocked(passkeyCeremony).mockRejectedValue(new Error('Confirmation cancelled'));
  await render();
  await click('Approve with passkey');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(host.querySelector('dialog')!.open).toBe(true);
  expect(vi.mocked(passkeyAPI).mock.calls.some(([path]) => path === 'decision')).toBe(false);
});

it('pauses the 2s pending poll while the document is hidden and resumes on return', async () => {
  let vis: DocumentVisibilityState = 'visible';
  const spy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => vis);
  try {
    pending = [];
    await render();
    const pendingCalls = () =>
      vi.mocked(passkeyAPI).mock.calls.filter(([path]) => path.startsWith('pending?')).length;
    const before = pendingCalls();
    expect(before).toBe(1);
    vis = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(pendingCalls()).toBe(before);
    vis = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(pendingCalls()).toBe(before + 1);
  } finally {
    spy.mockRestore();
  }
});

it('shows later approval requests after a cancelled passkey is retried and succeeds', async () => {
  vi.mocked(passkeyCeremony).mockRejectedValueOnce(
    Object.assign(Error('cancelled'), { name: 'NotAllowedError' }),
  );
  await render();
  // First attempt fails (sets blocked=true); dialog reopens so the human can retry.
  await click('Approve with passkey');
  expect(host.querySelector('dialog')!.open).toBe(true);
  // Second attempt succeeds and empties the pending list.
  await click('Approve with passkey');
  expect(host.querySelector('dialog')!.open).toBe(false);
  // A fresh request arrives later on the same chat. Without clearing `blocked`
  // on the confirmed terminal result, poll() skips every future request forever.
  const later = {
    ...request,
    id: 'request-later',
    fingerprint: 'immutable-later',
    payload: { ...request.payload, text: 'second message after retry' },
  };
  pending = [later];
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(host.querySelector('dialog')!.open).toBe(true);
  expect(host.textContent).toContain('second message after retry');
});

it('advances to a queued request when a blocked/cancelled-Deny request disappears at the broker', async () => {
  vi.mocked(passkeyCeremony).mockRejectedValueOnce(new Error('Confirmation cancelled'));
  await render();
  // Deny closes the dialog and latches `blocked` when the ceremony is cancelled.
  await click('Deny');
  expect(host.querySelector('dialog')!.open).toBe(false);
  // Request A expires/leaves the broker while request B is already queued.
  const next = {
    ...request,
    id: 'request-queued',
    fingerprint: 'immutable-queued',
    payload: { ...request.payload, text: 'queued behind cancelled deny' },
  };
  pending = [next];
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(host.querySelector('dialog')!.open).toBe(true);
  expect(host.textContent).toContain('queued behind cancelled deny');
});

it('does not resurrect a dismissed request when a later request finishes', async () => {
  vi.mocked(passkeyCeremony).mockRejectedValueOnce(
    Object.assign(Error('cancelled'), { name: 'NotAllowedError' }),
  );
  const second = {
    ...request,
    id: 'request-b',
    fingerprint: 'immutable-b',
    payload: { ...request.payload, text: 'second request' },
  };
  pending = [request, second];
  await render();
  // Fail once so Close appears, then dismiss request A without deciding it.
  await click('Approve with passkey');
  await click('Close');
  expect(host.querySelector('dialog')!.open).toBe(false);
  // Next poll surfaces request B; approving B refreshes pending (where A still
  // sits undecided at the broker) and must not reopen A.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(host.querySelector('dialog')!.open).toBe(true);
  expect(host.textContent).toContain('second request');
  const api = vi.mocked(passkeyAPI).getMockImplementation()!;
  vi.mocked(passkeyAPI).mockImplementation(async (path, body) => {
    if (path === 'decision') {
      pending = [request];
      return { ...second, state: 'complete' };
    }
    return api(path, body);
  });
  await click('Approve with passkey');
  expect(host.querySelector('dialog')!.open).toBe(false);
});

/**
 * ── THE CARD DOES NOT MOVE WHEN THE PASSKEY BEGINS ─────────────────────
 *
 * Step two leaves the top layer on purpose — `showModal()` paints above a
 * password manager's picker, which is the bug where 1Password's was visible
 * and unclickable — so the card is re-shown with `show()`. That swap moved
 * it sideways, reported as the second step not sitting where the first did.
 *
 * TWO causes, both in the UA stylesheet, both measured in a browser:
 *   · `inset-inline-end: 0` stayed in play under our `left: 50%`, so the box
 *     was constrained on both sides and `margin: auto` split the remainder —
 *     120px at 1280 wide.
 *   · `max-width: calc(100% - 6px - 2em)` clamped the MODAL state only —
 *     356px against 366px at 390 wide.
 *
 * jsdom has no layout, so this cannot measure. What it can do is hold the
 * two declarations that fix it, which is what a future tidy-up would remove.
 */
/** The stylesheet with its COMMENTS STRIPPED, so an assertion about a
 *  declaration cannot be satisfied — or broken — by the prose that
 *  describes it. The first version of this failed on the word `100vw`
 *  inside the comment explaining why `100vw` is not used. */
const dialogCss = () =>
  readFileSync(join(import.meta.dirname, 'SlackPasskeyApproval.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
const cssRule = (selector: string) => {
  const css = dialogCss();
  const at = css.indexOf(selector);
  expect(at, `${selector} is gone`).toBeGreaterThan(-1);
  return css.slice(at, css.indexOf('}', at));
};

it('the card releases the far insets the UA sets, so auto margins cannot split', () => {
  const nonModal = cssRule('.slack-passkey-dialog[open]:not(:modal)');
  expect(nonModal).toContain('right: auto');
  expect(nonModal).toContain('bottom: auto');
  expect(nonModal).toContain('translate: -50% -50%');
});

it('the card owns its own width, so the UA clamps neither state', () => {
  const base = cssRule('.slack-passkey-dialog {');
  expect(base).toContain('max-width: none');
  // `100%`, never `100vw`: the latter counts a classic scrollbar that the
  // positioning box does not.
  expect(base).toContain('calc(100% - 24px)');
  expect(base).not.toContain('100vw');
});
