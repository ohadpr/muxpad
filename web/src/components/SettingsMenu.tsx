import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { OPEN_SETTINGS_EVENT, isTeamShell } from '../lib/team';
import { AccountSection } from './AccountSection';
import { ClaudeAccountsSection } from './ClaudeOnboarding';
import { TeamSection, useIsTeamAdmin } from './TeamSection';

import { type PushState, disablePush, enablePush, getPushState, sendTestPush } from '../lib/push';
import {
  SYSTEM_PAIR,
  THEME_CHOICES,
  type ThemeChoice,
  getServerTheme,
  setServerTheme,
  themeInForce,
  updateSettings,
  useSettings,
} from '../settings';
import { InstallationSettings } from './InstallationSettings';
import { MachinesSettings } from './MachinesSettings';
import { PeersSettings } from './PeersSettings';
import { SecretsSettings } from './SecretsSettings';
import { SlackPasskeySettings } from './SlackPasskeySettings';
import './SettingsMenu.css';

export function SettingsMenu() {
  const settings = useSettings();
  const [open, setOpen] = useState(false);
  const [openedOnce, setOpenedOnce] = useState(false);
  const dialog = useRef<HTMLDialogElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  // ── NOTIFICATIONS IS ITS OWN SECTION ──────────────────────────────────
  // It was the last row of General, directly under the theme grid, and that
  // is where it read as part of the grid: "move the notifications thing to
  // another tab/place, they feel like the action button for picking a theme."
  // A lone "Enable" button on the right of a row, six pixels under a row of
  // theme tiles, is a button a reader will reasonably attach to the thing
  // above it — the proximity says so louder than the label does.
  //
  // It is not a General setting anyway: General is what this app LOOKS like,
  // and this is a permission the browser grants to a device. Its own section
  // also gives the push state somewhere to explain itself (see PushSection),
  // which a one-line row never had room for.
  //
  // ── THERE IS NO "GENERAL" ─────────────────────────────────────────────
  // General was three things: who you are signed in as and your Claude
  // subscriptions — both TEAM-ONLY, both render nothing on a personal install
  // — and the theme grid. So on a personal install it was the theme grid
  // under a heading that promised more ("weird that general settings is just
  // themes"). Each part is named for what it is now: Theme for everyone,
  // Account where there is an account to show. A team install opens on
  // Account, which is what General was opening to there.
  const team = isTeamShell();
  const [section, setSection] = useState<
    | 'account'
    | 'theme'
    | 'notifications'
    | 'secrets'
    | 'integrations'
    | 'machines'
    | 'installation'
    | 'peers'
    | 'team'
  >(team ? 'account' : 'theme');
  const teamAdmin = useIsTeamAdmin();
  // team-muxpad (identity batch): the sidebar's "who you are" opens Account.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const want = (e as CustomEvent<{ section?: string }>).detail?.section;
      if (want === 'account') setSection(isTeamShell() ? 'account' : 'theme');
      setOpenedOnce(true);
      setOpen(true);
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, []);
  useEffect(() => {
    if (!open) return;
    const el = dialog.current;
    el?.showModal();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      el?.close();
      document.body.style.overflow = previousOverflow;
      trigger.current?.focus();
    };
  }, [open]);

  return (
    <div className="settings-wrap">
      <button
        ref={trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        type="button"
        className="icon-btn"
        title="Settings"
        aria-label="Settings"
        onClick={() => {
          setOpenedOnce(true);
          setOpen((v) => !v);
        }}
      >
        <SvgGear />
      </button>
      {openedOnce &&
        createPortal(
          // biome-ignore lint/a11y/useKeyWithClickEvents: Native dialog provides Escape; this click only dismisses its backdrop.
          <dialog
            ref={dialog}
            className="settings-dialog"
            aria-labelledby="settings-title"
            onCancel={(event) => {
              event.preventDefault();
              setOpen(false);
            }}
            onClick={(event) => {
              if (event.target === event.currentTarget) {
                const bounds = event.currentTarget.getBoundingClientRect();
                if (
                  event.clientX < bounds.left ||
                  event.clientX > bounds.right ||
                  event.clientY < bounds.top ||
                  event.clientY > bounds.bottom
                )
                  setOpen(false);
              }
            }}
          >
            <header className="settings-chrome">
              <h2 id="settings-title">Settings</h2>
              {/* TWO LABELS, ONE CONTROL. On a pointer device the × is obvious
                  and Escape works. On a phone there is no Escape key, and the
                  dialog covers the screen to within 8px — so the backdrop tap
                  that dismisses it on desktop has no target worth aiming at,
                  and a muted 1.5rem glyph in the corner was the only way out.
                  Reported as "I can't close it". The word is the affordance;
                  the glyph stays for the pointer case. */}
              <button
                type="button"
                className="settings-close"
                aria-label="Close settings"
                onClick={() => setOpen(false)}
              >
                <span className="settings-close-word" aria-hidden="true">
                  Done
                </span>
                <span className="settings-close-x" aria-hidden="true">
                  ×
                </span>
              </button>
            </header>
            <div className="settings-layout">
              <aside className="settings-sidebar">
                <nav aria-label="Settings sections">
                  {/* INTEGRATIONS IS THE OWNER'S, and it came back. The
                      merge dropped the only mount of SlackPasskeySettings,
                      which is where the passkey is enrolled, where setup is
                      done, and where a timed grant is REVOKED — so a new
                      personal install had no way to enrol and an owner with a
                      live grant had no way to take it back. The component and
                      its server routes survived untouched; nothing rendered
                      them. A team install has no passkey and no broker, so it
                      does not get the section. */}
                  {/* `secrets` is in BOTH lists: it is not one person's
                      integration, it is somewhere an API key can live that is
                      not a transcript, and a team server needs that more than
                      a laptop does. `integrations` stays personal-only — that
                      is the passkey and the broker. */}
                  {/* INSTALLATION is the install's own configuration: the owner's
                      on a personal install, admins' on a team one. A member
                      never sees it — and the server refuses them anyway
                      (routes/install.ts); hiding it is courtesy, not the lock. */}
                  {(teamAdmin
                    ? ([
                        'account',
                        'theme',
                        'notifications',
                        'secrets',
                        'machines',
                        'installation',
                        'team',
                      ] as const)
                    : isTeamShell()
                      ? (['account', 'theme', 'notifications', 'secrets', 'machines'] as const)
                      : ([
                          'theme',
                          'notifications',
                          'secrets',
                          'integrations',
                          'machines',
                          'installation',
                          // OTHER MUXPADS (federation) is personal-only, as
                          // /api/peers is: a team install reading through its
                          // own tailnet identity is exactly what is refused.
                          'peers',
                        ] as const)
                  ).map((item) => (
                    <button
                      key={item}
                      type="button"
                      aria-current={section === item ? 'page' : undefined}
                      onClick={() => setSection(item)}
                    >
                      {item === 'peers'
                        ? 'Other muxpads'
                        : item.charAt(0).toUpperCase() + item.slice(1)}
                    </button>
                  ))}
                </nav>
              </aside>
              {/* NO SECTION HEADING. It printed the selected nav item back at
                  you — "General" in the list, "General" again as an h2 three
                  centimetres to its right — which is a title for a page that
                  already has one. The nav IS the heading. */}
              <div className="settings-body">
                <section hidden={section !== 'machines'} aria-label="Machines">
                  <MachinesSettings />
                </section>
                {team && (
                  <section hidden={section !== 'account'} aria-label="Account">
                    <AccountSection />
                    <ClaudeAccountsSection />
                  </section>
                )}
                <section hidden={section !== 'theme'} aria-label="Theme">
                  <ThemePicker chosen={themeInForce(settings)} />
                </section>
                {teamAdmin && (
                  <section hidden={section !== 'team'} aria-label="Team">
                    {section === 'team' && <TeamSection />}
                  </section>
                )}
                <section hidden={section !== 'notifications'} aria-label="Notification settings">
                  <PushSection />
                </section>
                <SecretsSettings active={open && section === 'secrets'} />
                {(teamAdmin || !isTeamShell()) && (
                  <InstallationSettings active={open && section === 'installation'} />
                )}
                {!isTeamShell() && <PeersSettings active={open && section === 'peers'} />}
                {/* Renders its own <section hidden={section !== 'integrations'}>. */}
                {!isTeamShell() && <SlackPasskeySettings active={open} section={section} />}
              </div>
            </div>
          </dialog>,
          document.body,
        )}
    </div>
  );
}

/**
 * THE PICKER HAS TO SHOW THE THEME, NOT NAME IT.
 *
 * It was a <select>. "System (Dracula / Alucard)" in a dropdown tells you
 * nothing about what any of them look like, and since demoscene a theme may
 * own the TYPEFACE and draw its own structure — so the thing the list was
 * hiding had grown to be most of what a theme is.
 *
 * Each tile paints itself with the real tokens. `[data-theme="x"]` is an
 * attribute selector, not a :root rule, so setting the attribute on a 96px
 * div inside the dialog gives that div the whole palette AND --ui-font. The
 * preview therefore cannot drift from the theme: there is no second copy of
 * the colours here, and a theme added later gets a correct tile for free.
 *
 * Real radio inputs rather than buttons with aria-checked: a radiogroup is one
 * tab stop with arrow keys inside it, which is the behaviour a grid of
 * mutually exclusive choices should have and the behaviour nobody writes
 * correctly by hand.
 */
/**
 * THE GRID SETS THE WHOLE INSTALL'S THEME.
 *
 * It wrote the CHAT's for a while — a theme lived on the tab row so it would
 * follow you between devices — and because a theme defines the rail's palette
 * as well as the pane's, switching chats repainted the entire window. One
 * value now, stored server-side and pushed to every open window (see
 * lib/app-theme), so there is one control and no "and also everywhere" button
 * beside it.
 */
export function ThemePicker({ chosen, group = 'theme' }: { chosen: ThemeChoice; group?: string }) {
  const [failed, setFailed] = useState(false);
  /**
   * Optimistic, and it UNDOES ITSELF when the write fails.
   *
   * The repaint has to happen on the press — a theme that waited for a round
   * trip feels like a toggle that sticks. But an earlier version swallowed the
   * error, so a server that could not store the value produced the worst
   * possible shape: the window repainted, the next poll delivered the old
   * value, and the theme snapped back with no explanation. Reported as "tried
   * to change the theme and it just didn't work, flickered and returned".
   *
   * Reverting here makes the failure immediate and legible instead of
   * arriving seconds later as a flicker, and the line under the grid says
   * what to do about it.
   *
   * THE PUSH IS WHAT MAKES THE OTHER WINDOWS FOLLOW, not this call — the
   * server emits `prefs.updated` to everyone, including us, and
   * `setServerTheme` is a no-op for a value already in force. So the local
   * repaint is only ever about latency.
   */
  const pick = (value: ThemeChoice) => {
    const before = getServerTheme();
    setFailed(false);
    setServerTheme(value);
    void api.setPref('theme', value).catch((err) => {
      console.error('could not store the theme', err);
      setServerTheme(before);
      setFailed(true);
    });
  };
  return (
    <fieldset className="settings-row settings-themes">
      <legend>Theme</legend>
      <div className="theme-grid">
        {THEME_CHOICES.map((t) => (
          <label key={t.value} className="theme-tile" data-chosen={t.value === chosen}>
            <input
              type="radio"
              name={group}
              value={t.value}
              checked={t.value === chosen}
              onChange={() => pick(t.value)}
            />
            {/* System is the only choice that is two themes, so its tile is
                two previews cut on the diagonal — the light one over the dark
                one, which is the thing the label was trying to say in words. */}
            {t.value === 'system' ? (
              <span className="theme-tile-preview theme-tile-split">
                <ThemeMock theme={SYSTEM_PAIR.dark} />
                <ThemeMock theme={SYSTEM_PAIR.light} />
              </span>
            ) : (
              <span className="theme-tile-preview">
                <ThemeMock theme={t.value} />
              </span>
            )}
            <span className="theme-tile-name">{t.label}</span>
          </label>
        ))}
      </div>
      {/* THERE IS NO "USE FOR EVERY CHAT" ANY MORE, and no way back to a
          default, because there is nothing to come back FROM: one theme, for
          the install. The button existed to clear a chat's override and
          promote it to the device default — two concepts that are now one
          value, and a control whose label described a distinction nobody
          asked for. */}
      {failed ? (
        <p className="settings-note" role="alert">
          Couldn’t save the theme. The server may be running a build from before it moved off this
          browser — restart muxpad and try again.
        </p>
      ) : null}
    </fieldset>
  );
}

/** A muxpad in miniature: the rail, a head, and three lines of a chat. */
function ThemeMock({ theme }: { theme: string }) {
  return (
    <span className="theme-mock" data-theme={theme} aria-hidden="true">
      <span className="theme-mock-rail">
        <i className="theme-mock-dot" />
        <i className="theme-mock-row" />
        <i className="theme-mock-row theme-mock-row--on" />
      </span>
      <span className="theme-mock-page">
        {/* "Aa" in the theme's own --ui-font: on half of these the typeface
            is the headline and the palette is the footnote. */}
        <b className="theme-mock-aa">Aa</b>
        <i className="theme-mock-line" />
        <i className="theme-mock-line theme-mock-line--short" />
      </span>
    </span>
  );
}

/**
 * PUSH NOTIFICATIONS, as a section rather than a row.
 *
 * Web Push needs https and, on iOS, the installed PWA; where those do not
 * hold this says why instead of offering a button that cannot work. Enable
 * must run inside the click handler — iOS auto-denies a permission prompt
 * that does not come from a gesture.
 *
 * It was one row at the foot of General, under the theme grid, where its lone
 * Enable button read as an action on the tiles above it. With a section of
 * its own there is room to say what the thing actually does, which a row
 * never had: a reader deciding whether to grant a permission is the one
 * reader in this dialog who needs a sentence.
 */
function PushSection() {
  const [state, setState] = useState<PushState | 'loading'>('loading');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void getPushState().then(setState);
  }, []);

  const toggle = async () => {
    setBusy(true);
    try {
      setState(state === 'enabled' ? await disablePush() : await enablePush());
    } catch (err) {
      console.error('push toggle failed', err);
      setState(await getPushState());
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h3 className="settings-heading">Notifications</h3>
      <p className="settings-blurb">
        A push on your phone and your desktop when a chat needs you — a question, a finished run, a
        watch you asked for. Nothing routine: a turn that ends while you are looking at it sends
        nothing.
      </p>
      {state === 'unsupported' ? (
        <p className="settings-note">
          Not available here — web push needs https, and on iOS it needs muxpad added to the home
          screen.
        </p>
      ) : state === 'denied' ? (
        <p className="settings-note">
          Blocked in your browser settings for this site. Allow notifications there and reopen this
          dialog.
        </p>
      ) : (
        <div className="settings-push-actions">
          <button
            id="push-toggle"
            type="button"
            disabled={busy || state === 'loading'}
            onClick={() => void toggle()}
          >
            {state === 'enabled' ? 'Disable notifications' : 'Enable notifications'}
          </button>
          {state === 'enabled' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void sendTestPush().catch((err) => console.error(err))}
            >
              Send a test
            </button>
          )}
        </div>
      )}
    </>
  );
}

function SvgGear() {
  // Lucide-style gear — clean, geometric, eight teeth.
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}
