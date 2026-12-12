import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type MyClaude,
  OPEN_CLAUDE_CONNECT_EVENT,
  type OwnedAccount,
  cancelConnect,
  dismissPrompt,
  fetchMyClaude,
  markWelcomed,
  openClaudeConnect,
  startConnect,
  submitCode,
} from '../lib/claude-onboarding';
import { isTeamShell } from '../lib/team';
import './ClaudeOnboarding.css';

/**
 * TEAM ONBOARDING: the first-run welcome, the connect flow, and ONE kind of
 * reminder.
 *
 * CONTRIBUTING IS OPTIONAL. The welcome suggests connecting a Claude
 * subscription and says why it helps; Skip is a full-size button beside it.
 * Somebody who skips has a working muxpad on whatever accounts the pool has,
 * and is NEVER reminded — they have nothing broken. The only reminder is for
 * a subscription a person DID connect whose login has since failed.
 *
 * Mounted once in AppLayout. A team server only; a personal install renders
 * nothing and makes no request.
 *
 * The flow, end to end: the server starts `claude auth login` against a
 * profile directory for this person; muxpad shows Anthropic's sign-in link;
 * the person authorises with THEIR account in a new tab, Anthropic's page
 * shows them a code, they paste it here, and the server feeds it to the
 * waiting CLI. The code goes browser → server → CLI stdin, and nowhere else.
 */
type Open = null | { step: 'welcome' } | { step: 'connect'; accountId?: string };

export function ClaudeOnboarding() {
  const [state, setState] = useState<MyClaude | null>(null);
  const [open, setOpen] = useState<Open>(null);

  const refresh = useCallback(() => {
    fetchMyClaude()
      .then((s) => {
        setState(s);
        // First sight: the welcome opens by itself, once.
        if (s.enabled && s.onboarded === false) setOpen((o) => o ?? { step: 'welcome' });
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!isTeamShell()) return;
    refresh();
    // A connected login can die while the page is open; ask again now and
    // then. One small GET, and only on a team server.
    const t = window.setInterval(refresh, 5 * 60_000);
    const onOpen = (e: Event) => {
      const accountId = (e as CustomEvent<{ accountId?: string }>).detail?.accountId;
      setOpen(accountId ? { step: 'connect', accountId } : { step: 'connect' });
    };
    window.addEventListener(OPEN_CLAUDE_CONNECT_EVENT, onOpen);
    return () => {
      window.clearInterval(t);
      window.removeEventListener(OPEN_CLAUDE_CONNECT_EVENT, onOpen);
    };
  }, [refresh]);

  if (!state?.enabled) return null;

  const close = () => {
    // Closing the welcome in any way counts as having seen it. It is not
    // shown again, and nothing replaces it.
    if (state.onboarded === false) void markWelcomed().then(refresh, refresh);
    else refresh();
    setOpen(null);
  };

  const dead = (state.accounts ?? []).filter((a) => a.health.state === 'signed_out');
  return open ? (
    <OnboardingDialog open={open} state={state} onClose={close} onConnected={refresh} />
  ) : state.prompt === 'signed_out' && dead.length ? (
    <ReconnectBanner
      accounts={dead}
      onOpen={() => setOpen({ step: 'connect', accountId: (dead[0] as OwnedAccount).id })}
      onDismiss={() => void dismissPrompt().then(refresh, refresh)}
    />
  ) : null;
}

/** The one reminder there is: a subscription YOU connected was signed out. */
function ReconnectBanner({
  accounts,
  onOpen,
  onDismiss,
}: {
  accounts: OwnedAccount[];
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const text =
    accounts.length === 1
      ? `Your Claude subscription “${accounts[0]?.label}” was signed out of the team pool.`
      : `${accounts.length} of your Claude subscriptions were signed out of the team pool.`;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a live region announcing account state; same call as UpdateBanner.
    <div className="claude-banner" role="status" aria-live="polite" data-kind="signed_out">
      <span className="claude-banner-text">{text}</span>
      <button type="button" className="claude-banner-action" onClick={onOpen}>
        Reconnect
      </button>
      <button
        type="button"
        className="claude-banner-dismiss"
        aria-label="Dismiss"
        title="Hide this. Reconnect any time from Settings → Account → Claude subscriptions."
        onClick={onDismiss}
      >
        ×
      </button>
    </div>
  );
}

function OnboardingDialog({
  open,
  state,
  onClose,
  onConnected,
}: {
  open: NonNullable<Open>;
  state: MyClaude;
  onClose: () => void;
  onConnected: () => void;
}) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const [step, setStep] = useState<'welcome' | 'connect'>(open.step);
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
        if (step === 'connect') void cancelConnect().catch(() => {});
        onClose();
      }}
    >
      {step === 'welcome' ? (
        <Welcome onNext={() => setStep('connect')} onSkip={onClose} />
      ) : (
        <Connect
          state={state}
          accountId={open.step === 'connect' ? open.accountId : undefined}
          onClose={onClose}
          onConnected={onConnected}
        />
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
      <h3>Optional: add your Claude subscription</h3>
      <p>
        Agents here run on a shared pool of Claude subscriptions. Adding yours gives everyone’s
        agents more capacity, and when one subscription hits its usage limit the pool moves new work
        to the next. It takes about a minute: you sign in to your own Claude account and paste back
        a code.
      </p>
      <p className="claude-onb-note">
        You don’t need to. muxpad works the same either way, on the subscriptions the team already
        has. You can add one later in Settings → Account → Claude subscriptions.
      </p>
      <div className="claude-onb-actions claude-onb-choice">
        <button type="button" className="claude-onb-secondary" onClick={onSkip}>
          Skip
        </button>
        <button type="button" className="claude-onb-primary" onClick={onNext}>
          Add my subscription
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
  accountId,
  onClose,
  onConnected,
}: {
  state: MyClaude;
  /** Reconnect this account. Absent: add another. */
  accountId: string | undefined;
  onClose: () => void;
  onConnected: () => void;
}) {
  const matchingPending =
    state.pending &&
    (accountId !== undefined
      ? state.pending.accountId === undefined || state.pending.accountId === accountId
      : state.pending.existing !== true)
      ? state.pending
      : null;
  const [phase, setPhase] = useState<Phase>(() =>
    matchingPending
      ? { at: 'code', id: matchingPending.id, url: matchingPending.url }
      : { at: 'idle' },
  );
  const [code, setCode] = useState('');
  const target = accountId ? state.accounts?.find((a) => a.id === accountId) : undefined;
  const already = state.accounts?.length ?? 0;

  const begin = () => {
    setPhase({ at: 'starting' });
    startConnect(accountId)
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
      <h2 id="claude-onb-title">
        {target
          ? `Reconnect “${target.label}”`
          : already
            ? 'Add another Claude subscription'
            : 'Add your Claude subscription'}
      </h2>
      {target?.health.state === 'signed_out' ? (
        <p className="claude-onb-status" data-state="signed_out">
          Its login expired or was revoked. Sign in again with the same Claude account to put it
          back in the pool.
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
            You will sign in to a Claude account (Pro or Max) on Anthropic’s site. Anthropic then
            shows you a code; you paste it here. muxpad never sees your password.
          </p>
          {!target && already ? (
            <p className="claude-onb-note">
              Use a different Claude account from the {already === 1 ? 'one' : `${already}`} you
              already added — signing the same account in twice adds no capacity.
            </p>
          ) : null}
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
              and sign in.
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
            Connected. It is in the team pool as “{phase.label}”. If its login ever stops working,
            you’ll see a note asking you to reconnect it.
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

/**
 * Settings → Account → Claude subscriptions: where somebody who skipped finds
 * it later, and where an owner with several subscriptions manages them. A
 * team server only; says nothing on a personal install.
 */
export function ClaudeAccountsSection() {
  const [state, setState] = useState<MyClaude | null>(null);
  useEffect(() => {
    if (!isTeamShell()) return;
    let live = true;
    const load = () =>
      fetchMyClaude()
        .then((s) => live && setState(s))
        .catch(() => {});
    void load();
    // The dialog lives in ClaudeOnboarding; re-read when it might have changed.
    const again = () => window.setTimeout(load, 1_000);
    window.addEventListener('focus', again);
    return () => {
      live = false;
      window.removeEventListener('focus', again);
    };
  }, []);
  if (!state?.enabled) return null;
  const accounts = state.accounts ?? [];
  return (
    <div className="settings-claude" aria-label="Claude subscriptions">
      <h3>Claude subscriptions</h3>
      <p className="settings-claude-note">
        Optional. Subscriptions you add join the team’s pool: everyone’s agents get more capacity,
        and work moves to the next subscription when one hits its usage limit.
      </p>
      {accounts.length ? (
        <ul className="settings-claude-list">
          {accounts.map((a) => (
            <li key={a.id} data-state={a.health.state}>
              <span>{a.label}</span>
              <span className="settings-claude-state">
                {a.health.state === 'ok'
                  ? 'connected'
                  : a.health.state === 'full'
                    ? 'connected · at its usage limit for now'
                    : a.health.state === 'signed_out'
                      ? 'signed out'
                      : 'switched off by an admin'}
              </span>
              {a.health.state === 'signed_out' ? (
                <button type="button" onClick={() => openClaudeConnect(a.id)}>
                  Reconnect
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {state.blocked ? (
        <p className="settings-claude-note">{state.blocked}</p>
      ) : (
        <button type="button" onClick={() => openClaudeConnect()}>
          {accounts.length ? 'Add another subscription' : 'Add a subscription'}
        </button>
      )}
    </div>
  );
}
