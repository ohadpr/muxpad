import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type MyClaude,
  OPEN_CLAUDE_CONNECT_EVENT,
  cancelConnect,
  dismissPrompt,
  fetchMyClaude,
  markWelcomed,
  startConnect,
  submitCode,
} from '../lib/claude-onboarding';
import { isTeamShell } from '../lib/team';
import './ClaudeOnboarding.css';

/**
 * TEAM ONBOARDING: the first-run welcome, the connect-your-subscription flow,
 * and the reminder when your subscription is not (or no longer) in the pool.
 *
 * Mounted once in AppLayout. A team server only; a personal install renders
 * nothing and makes no request.
 *
 * The flow, end to end: the server starts `claude auth login` against this
 * person's own profile directory and hands back Anthropic's sign-in link; the
 * person authorises with THEIR account in a new tab, Anthropic's page shows
 * them a code, they paste it here, and the server feeds it to the waiting CLI.
 * The code goes browser → server → CLI stdin, and nowhere else.
 */
export function ClaudeOnboarding() {
  const [state, setState] = useState<MyClaude | null>(null);
  const [open, setOpen] = useState<null | 'welcome' | 'connect'>(null);

  const refresh = useCallback(() => {
    fetchMyClaude()
      .then((s) => {
        setState(s);
        // First sight: the welcome opens by itself, once.
        if (s.enabled && s.onboarded === false) setOpen((o) => o ?? 'welcome');
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!isTeamShell()) return;
    refresh();
    // A login can die while the page is open; ask again now and then. Cheap:
    // one small GET, and only on a team server.
    const t = window.setInterval(refresh, 5 * 60_000);
    const onOpen = () => setOpen('connect');
    window.addEventListener(OPEN_CLAUDE_CONNECT_EVENT, onOpen);
    return () => {
      window.clearInterval(t);
      window.removeEventListener(OPEN_CLAUDE_CONNECT_EVENT, onOpen);
    };
  }, [refresh]);

  if (!state?.enabled) return null;

  const close = () => {
    // Closing the welcome in any way counts as having seen it; it is not
    // shown again, and the reminder (below) is what remains.
    if (state.onboarded === false) void markWelcomed().then(refresh, refresh);
    else refresh();
    setOpen(null);
  };

  return (
    <>
      {open ? (
        <OnboardingDialog
          start={open}
          state={state}
          onClose={close}
          onConnected={() => {
            refresh();
          }}
        />
      ) : state.prompt ? (
        <ReconnectBanner
          kind={state.prompt}
          onOpen={() => setOpen('connect')}
          onDismiss={() => void dismissPrompt().then(refresh, refresh)}
        />
      ) : null}
    </>
  );
}

/** The persistent, dismissible reminder. Only ever about YOUR account. */
function ReconnectBanner({
  kind,
  onOpen,
  onDismiss,
}: {
  kind: 'never_connected' | 'signed_out';
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const text =
    kind === 'signed_out'
      ? 'Your Claude subscription was signed out of the team pool.'
      : 'Your Claude subscription isn’t in the team pool yet.';
  return (
    // biome-ignore lint/a11y/useSemanticElements: a live region announcing account state; same call as UpdateBanner.
    <div className="claude-banner" role="status" aria-live="polite" data-kind={kind}>
      <span className="claude-banner-text">{text}</span>
      <button type="button" className="claude-banner-action" onClick={onOpen}>
        {kind === 'signed_out' ? 'Reconnect' : 'Connect'}
      </button>
      <button
        type="button"
        className="claude-banner-dismiss"
        aria-label="Dismiss"
        title="Hide this. Connect any time from your name at the foot of the sidebar."
        onClick={onDismiss}
      >
        ×
      </button>
    </div>
  );
}

function OnboardingDialog({
  start,
  state,
  onClose,
  onConnected,
}: {
  start: 'welcome' | 'connect';
  state: MyClaude;
  onClose: () => void;
  onConnected: () => void;
}) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const [step, setStep] = useState<'welcome' | 'connect'>(start);
  useEffect(() => {
    const el = ref.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="claude-onb"
      aria-labelledby="claude-onb-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {step === 'welcome' ? (
        <Welcome onNext={() => setStep('connect')} onSkip={onClose} />
      ) : (
        <Connect state={state} onClose={onClose} onConnected={onConnected} />
      )}
    </dialog>
  );
}

function Welcome({ onNext, onSkip }: { onNext: () => void; onSkip: () => void }) {
  return (
    <div className="claude-onb-body">
      <h2 id="claude-onb-title">Welcome to muxpad</h2>
      <p>
        muxpad is a cockpit for running agents and watching them work. Each row in the sidebar is a
        chat, an agent or a terminal; you start them, read along while they run, and step in when
        they need you.
      </p>
      <p>
        <strong>Your chats are visible to the team by default.</strong> Anyone here can read them,
        and only you (or an admin) can act in them. You can make any chat private from its menu.
      </p>
      <h3>One thing to set up: your Claude subscription</h3>
      <p>
        The agents here run on Claude subscriptions that people on the team contribute. muxpad keeps
        them in one pool and moves work to the next subscription when one hits its usage limit.
        Connecting yours adds it to that pool. It takes about a minute: you sign in to your own
        Claude account and paste back a code.
      </p>
      <p className="claude-onb-note">
        If you skip, you can still use muxpad. Your agents run on the subscriptions others have
        connected, and a reminder stays at the top until you connect yours (or hide it). You can
        connect any time from your name at the foot of the sidebar → <em>Claude subscription</em>.
      </p>
      <div className="claude-onb-actions">
        <button type="button" className="claude-onb-secondary" onClick={onSkip}>
          Skip for now
        </button>
        <button type="button" className="claude-onb-primary" onClick={onNext}>
          Connect my subscription
        </button>
      </div>
    </div>
  );
}

type Phase =
  | { at: 'idle' }
  | { at: 'starting' }
  | { at: 'code'; id: string; url: string; error?: string; busy?: boolean }
  | { at: 'done'; label: string }
  | { at: 'failed'; error: string };

function Connect({
  state,
  onClose,
  onConnected,
}: {
  state: MyClaude;
  onClose: () => void;
  onConnected: () => void;
}) {
  const [phase, setPhase] = useState<Phase>(() =>
    state.pending ? { at: 'code', ...state.pending } : { at: 'idle' },
  );
  const [code, setCode] = useState('');
  const health = state.account?.health;

  const begin = () => {
    setPhase({ at: 'starting' });
    startConnect()
      .then((s) => setPhase({ at: 'code', id: s.id, url: s.url }))
      .catch((e: Error) => setPhase({ at: 'failed', error: e.message }));
  };
  const send = () => {
    if (phase.at !== 'code') return;
    setPhase({ at: 'code', id: phase.id, url: phase.url, busy: true });
    submitCode(phase.id, code)
      .then((r) => {
        if (r.ok) {
          setCode('');
          setPhase({ at: 'done', label: r.account.label });
          onConnected();
        } else if (r.retry) setPhase({ ...phase, busy: false, error: r.error });
        else setPhase({ at: 'failed', error: r.error });
      })
      .catch((e: Error) => setPhase({ ...phase, busy: false, error: e.message }));
  };
  const abandon = () => {
    if (phase.at === 'code') void cancelConnect().catch(() => {});
    onClose();
  };

  return (
    <div className="claude-onb-body">
      <h2 id="claude-onb-title">Connect your Claude subscription</h2>
      {state.account && health ? (
        <p className="claude-onb-status" data-state={health.state}>
          {health.state === 'signed_out'
            ? `Your subscription (“${state.account.label}”) was signed out — its login expired or was revoked. Sign in again to put it back in the pool.`
            : health.state === 'disabled'
              ? 'Your subscription is in the pool but an admin has switched it off.'
              : `Your subscription (“${state.account.label}”) is connected. Signing in again replaces its login.`}
        </p>
      ) : null}

      {state.blocked && phase.at === 'idle' ? (
        <>
          <p className="claude-onb-error">{state.blocked}</p>
          <div className="claude-onb-actions">
            <button type="button" className="claude-onb-secondary" onClick={onClose}>
              Close
            </button>
          </div>
        </>
      ) : null}

      {(phase.at === 'idle' && !state.blocked) || phase.at === 'starting' ? (
        <>
          <p>
            You will sign in to <strong>your own</strong> Claude account (Pro or Max) on Anthropic’s
            site. Anthropic then shows you a code; you paste it here. muxpad never sees your
            password.
          </p>
          <div className="claude-onb-actions">
            <button type="button" className="claude-onb-secondary" onClick={abandon}>
              Not now
            </button>
            <button
              type="button"
              className="claude-onb-primary"
              disabled={phase.at === 'starting'}
              onClick={begin}
            >
              {phase.at === 'starting' ? 'Preparing sign-in…' : 'Start'}
            </button>
          </div>
        </>
      ) : null}

      {phase.at === 'code' ? (
        <>
          <ol className="claude-onb-steps">
            <li>
              <a
                className="claude-onb-link"
                href={phase.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open the Claude sign-in page
              </a>{' '}
              and sign in with your own account.
            </li>
            <li>Approve access. Anthropic shows a code.</li>
            <li>
              Copy all of it (it has a <code>#</code> in the middle) and paste it here:
            </li>
          </ol>
          <form
            className="claude-onb-code"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <input
              aria-label="Authorization code"
              autoComplete="off"
              spellCheck={false}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Paste the code"
            />
            <button
              type="submit"
              className="claude-onb-primary"
              disabled={!code.trim() || !!phase.busy}
            >
              {phase.busy ? 'Signing in…' : 'Connect'}
            </button>
          </form>
          {phase.error ? <p className="claude-onb-error">{phase.error}</p> : null}
          <div className="claude-onb-actions">
            <button type="button" className="claude-onb-secondary" onClick={abandon}>
              Cancel
            </button>
          </div>
        </>
      ) : null}

      {phase.at === 'done' ? (
        <>
          <p className="claude-onb-ok">
            Connected. Your subscription is in the team pool as “{phase.label}”. If its login ever
            stops working, you’ll see a note here asking you to reconnect.
          </p>
          <div className="claude-onb-actions">
            <button type="button" className="claude-onb-primary" onClick={onClose}>
              Done
            </button>
          </div>
        </>
      ) : null}

      {phase.at === 'failed' ? (
        <>
          <p className="claude-onb-error">{phase.error}</p>
          <div className="claude-onb-actions">
            <button type="button" className="claude-onb-secondary" onClick={onClose}>
              Close
            </button>
            <button type="button" className="claude-onb-primary" onClick={begin}>
              Try again
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}
