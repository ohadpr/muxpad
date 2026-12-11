vi.mock('./SlackApprovalAlert', () => ({
  SlackApprovalAlert: ({ paneId }: { paneId: string }) => (
    <div data-testid="owner-approvals">{paneId}</div>
  ),
}));
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PersonalApprovals } from './PersonalApprovals';

/**
 * ── THE POLL THAT NOBODY SAW ────────────────────────────────────────────
 *
 * The real alert asks `/api/slack/passkey/status` every 15 seconds and
 * swallows whatever comes back, so on a team server — where that namespace
 * does not exist — it drew nothing, logged a 404 in the browser console, and
 * did it again a quarter of a minute later, per open tab, forever. It was
 * found by probing a real team install, not by a test, because every test it
 * had was about what it RENDERS, and it renders nothing either way.
 *
 * So these are about whether the component is MOUNTED.
 */
/** The server's mark on the shell, which is the whole input. */
function shell(team: boolean) {
  if (team) document.documentElement.dataset.team = '1';
  else document.documentElement.removeAttribute('data-team');
}

let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
});
afterEach(() => {
  host.remove();
  shell(false);
  vi.restoreAllMocks();
});

function mount() {
  act(() => {
    createRoot(host).render(<PersonalApprovals paneId="p1" />);
  });
  return host.querySelector('[data-testid="owner-approvals"]');
}

it('is not mounted at all on a TEAM install — not even for one frame', () => {
  shell(true);
  expect(mount()).toBeNull();
});

it('stays on a PERSONAL install', () => {
  shell(false);
  expect(mount()).not.toBeNull();
});

it('an UNMARKED shell reads as personal — the server decides, not this', () => {
  // The same rule as mayUseTerminal (lib/me.ts). Being wrong this way draws a
  // card nothing will use; being wrong the other way loses the passkey card
  // on the install that needs it, and a Slack post then waits on a dialog
  // that never opens.
  document.documentElement.dataset.team = '0';
  expect(mount()).not.toBeNull();
});
