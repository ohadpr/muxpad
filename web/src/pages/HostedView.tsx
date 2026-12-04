import {
  APP_STATE_LABEL,
  APP_STATE_STATUS,
  type AppWithStatus,
  type Artifact,
  type PublicBaseInfo,
} from '@muxpad/shared';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { Suspense, lazy, useState } from 'react';
import { StatusMark } from '../components/StatusMark';
/** Lazily, for the reason in ShellPaneBody: the terminal emulator is ~300 KB
 *  and must not sit on the critical path of a view that may never show one. */
const XtermPane = lazy(() =>
  import('../components/XtermPane').then((m) => ({ default: m.XtermPane })),
);
import { appDetail, formatBytes, formatDate, hostedApi, useHosted } from '../lib/hosted';
import { noticeFromError } from '../lib/notice-store';
import { useArmed } from '../lib/use-armed';
import { useDocumentTitle } from '../use-document-title';
import './HostedView.css';

/**
 * ARTIFACTS and APPS — two destinations, one file.
 *
 *   APPS       running local web servers muxpad supervises. Private (tailnet
 *              only), have logs, can be started and stopped.
 *   ARTIFACTS  static trees published to a public URL, with versions.
 *
 * THEY USED TO BE ONE PAGE CALLED "HOSTED", under one sidebar entry, and the
 * argument for that was that "what am I hosting, and is it up?" spans both.
 * It does not: the two questions people actually arrive with are "where is
 * the thing I made" and "is that server up", and neither is answered by a
 * label that names the one property the two kinds share — having a URL.
 * Everything else about them differs, which the page already admitted by
 * listing them under separate headers with separate action sets: an app can
 * be stopped, an artifact cannot; an artifact has a public link worth copying
 * and an expiry, an app deliberately has neither and is reachable only on the
 * tailnet.
 *
 * So the rail carries two entries and this renders ONE kind at a time. Same
 * data hook, same rows — the split is in the navigation, not in a second copy
 * of the list. `/hosted` still answers, as a redirect, because links to it
 * exist in transcripts and in people's heads.
 *
 * The status rail is the sidebar's StatusMark, unchanged, reading the shared
 * APP_STATE_STATUS mapping. There is no second status vocabulary in muxpad —
 * the mark answers "should I look?", the row's own line answers "what exactly?".
 *
 * Mobile-first: rows are a wrapping flex, every control is at least 44px tall
 * on touch, and nothing is revealed by hover — hover only ever *brightens*
 * something already visible.
 */
export type HostedKind = 'apps' | 'artifacts';

const KIND: Record<
  HostedKind,
  { title: string; sub: string; note: string; docTitle: string; public: boolean }
> = {
  apps: {
    title: 'Apps',
    sub: 'Local web servers muxpad keeps running. Reachable on your tailnet only.',
    note: 'tailnet only',
    docTitle: 'muxpad — apps',
    public: false,
  },
  artifacts: {
    title: 'Artifacts',
    sub: 'Pages and reports published to a public URL. A new link answers for 7 days.',
    note: 'public',
    docTitle: 'muxpad — artifacts',
    public: true,
  },
};

export function AppsView() {
  return <HostedView kind="apps" />;
}

export function ArtifactsView() {
  return <HostedView kind="artifacts" />;
}

function HostedView({ kind }: { kind: HostedKind }) {
  const { apps, artifacts, base, loading, error, refresh } = useHosted();
  const meta = KIND[kind];
  useDocumentTitle(meta.docTitle);

  return (
    <div className="hosted">
      <div className="hosted-inner">
        <header className="hosted-head">
          <div>
            <h1 className="hosted-title">{meta.title}</h1>
            <p className="hosted-sub">{meta.sub}</p>
          </div>
          <button
            type="button"
            className="hosted-btn hosted-btn-quiet"
            onClick={() => void refresh()}
            title="Check again now"
          >
            Refresh
          </button>
        </header>

        {/* aria-live rather than role="status": the list underneath stays on
            screen through an error (a stale reading is still the best guess at
            the truth), so this is an announcement layered over live content,
            not a status region replacing it. */}
        {error && (
          <p className="hosted-error" aria-live="polite">
            {error}
          </p>
        )}

        <section className="hosted-section" aria-labelledby="hosted-kind-h">
          {/* THE HEADING STAYS, under a page title that says the same word.
              It is what carries the note beside it — "tailnet only", "public"
              — and that note is the one thing a reader must not have to infer
              from the title. One page, one section: no second kind is listed
              below it any more. */}
          <div className="hosted-section-head">
            <h2 className="hosted-section-label" id="hosted-kind-h">
              {meta.title}
            </h2>
            <span
              className={
                meta.public
                  ? 'hosted-section-note hosted-section-note-public'
                  : 'hosted-section-note'
              }
            >
              {meta.note}
            </span>
            {/* The base every artifact link is built from. Worth a permanent
                line because its failure is otherwise SILENT: a tunnel whose
                process died, or one on a port the recipient's network blocks,
                makes every link on this page useless while the page looks
                fine. */}
            {kind === 'artifacts' && base && <BaseNote base={base} />}
          </div>
          {kind === 'apps' ? (
            loading && apps.length === 0 ? (
              <p className="hosted-empty">Loading…</p>
            ) : apps.length === 0 ? (
              <EmptyState
                line="No apps registered."
                hint="muxpad app add --name=Notes --url=https://host:4322 --cwd=~/notes -- ./start"
              />
            ) : (
              <ul className="hosted-list">
                {apps.map((app) => (
                  <AppRow key={app.id} app={app} onChanged={refresh} />
                ))}
              </ul>
            )
          ) : loading && artifacts.length === 0 ? (
            <p className="hosted-empty">Loading…</p>
          ) : artifacts.length === 0 ? (
            <EmptyState
              line="Nothing published."
              hint="muxpad publish ./report.html --name=report"
            />
          ) : (
            <ul className="hosted-list">
              {artifacts.map((a) => (
                <ArtifactRow key={a.slug} artifact={a} onChanged={refresh} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function BaseNote({ base }: { base: PublicBaseInfo }) {
  if (!base.url) {
    return (
      <span className="hosted-base hosted-base-bad" title={base.warning}>
        no public URL — links are local-only
      </span>
    );
  }
  const host = (() => {
    try {
      return new URL(base.url).host;
    } catch {
      return base.url;
    }
  })();
  // `reachable === false` is the loud case: something IS configured and it is
  // not answering, so every Copy link on this page is handing out a dead URL.
  const bad = base.reachable === false;
  // The QUIET case, and the one that actually cost nine days of links: a
  // Cloudflare quick tunnel reports `reachable: true` right up until the
  // restart that reassigns its hostname, at which point every Copy link on this
  // page is dead forever. Not styled as an error — it is working — but the page
  // must not present it as a permanent address, because it looks like one.
  const ephemeral = base.durability === 'ephemeral';
  // The mirror image, now that the DEFAULT base is the tailnet one: these links
  // are permanent and they are NOT shareable. A page of Copy buttons that says
  // nothing invites someone to paste one into a chat where it cannot be opened,
  // which is the same class of mistake `· temporary` exists to prevent — just in
  // the other direction. Neither is an error state; both are the truth.
  const tailnetOnly = base.durability === 'tailnet';
  return (
    <span
      className={`hosted-base${bad ? ' hosted-base-bad' : ''}`}
      title={base.note ?? base.warning ?? `Links are built from ${base.url} (${base.source})`}
    >
      {bad ? '⚠ ' : ''}
      {host}
      {bad ? ' not answering' : ephemeral ? ' · temporary' : tailnetOnly ? ' · tailnet only' : ''}
    </span>
  );
}

function EmptyState({ line, hint }: { line: string; hint: string }) {
  return (
    <div className="hosted-empty">
      <p className="hosted-empty-line">{line}</p>
      {/* The empty state teaches the verb rather than apologising. There is no
          "+ Add" button because registering an app needs a command and a
          directory — a form that would be worse than the one-liner. */}
      <code className="hosted-empty-hint">{hint}</code>
    </div>
  );
}

function AppRow({ app, onChanged }: { app: AppWithStatus; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  // The chip carries the STATE; this carries only what the chip cannot say.
  const detail = appDetail(app);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (err) {
      console.error('hosted action failed', err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="hosted-row" data-kind="app" data-state={app.state}>
      <div className="hosted-row-main">
        <StatusMark status={APP_STATE_STATUS[app.state]} className="hosted-row-mark" />
        <div className="hosted-row-text">
          <div className="hosted-row-title">
            <span className="hosted-row-name">{app.name}</span>
            <span className="hosted-chip" data-state={app.state}>
              {APP_STATE_LABEL[app.state]}
            </span>
          </div>
          {detail && <div className="hosted-row-meta">{detail}</div>}
          <div className="hosted-row-meta hosted-row-mono">{app.url}</div>
        </div>
      </div>
      <div className="hosted-actions">
        {/* Opening an app is a ROUTE, not a tab: the view is ephemeral and
            closing it does not touch the process. */}
        <Link
          className="hosted-btn hosted-btn-primary"
          to="/hosted/a/$slug"
          params={{ slug: app.slug }}
        >
          Open
        </Link>
        <Link
          className="hosted-btn"
          to="/hosted/a/$slug"
          params={{ slug: app.slug }}
          search={{ logs: true }}
        >
          Logs
        </Link>
        {app.enabled ? (
          <button
            type="button"
            className="hosted-btn"
            disabled={busy}
            onClick={() => void run(() => hostedApi.stopApp(app.slug))}
          >
            Stop
          </button>
        ) : (
          <button
            type="button"
            className="hosted-btn"
            disabled={busy}
            onClick={() => void run(() => hostedApi.startApp(app.slug))}
          >
            Start
          </button>
        )}
        {/* Ghost treatment AND pushed to its own end of the row: it used to sit
            immediately beside Stop with identical weight, which on a phone is
            one mis-tap from destroying an app. Everything else here is
            one-tap; this one is quiet, separated, and confirmed. */}
        <ArmedDanger
          busy={busy}
          label="Delete"
          armedLabel="Click again — unregisters it"
          title={`Unregister ${app.name}. Its files are untouched; the server stops.`}
          onConfirm={() => void run(() => hostedApi.removeApp(app.slug))}
        />
      </div>
    </li>
  );
}

/**
 * The destructive button on a hosted row, asking in place.
 *
 * Both of these used `confirm()`; see lib/use-armed for why none of them do
 * any more. The label is the question — there is room for words here, unlike
 * the sidebar's 20px ×, so the armed state SAYS what the second click does
 * instead of relying on colour alone.
 */
function ArmedDanger({
  busy,
  label,
  armedLabel,
  title,
  onConfirm,
}: {
  busy: boolean;
  label: string;
  armedLabel: string;
  title: string;
  onConfirm: () => void;
}) {
  const { armed, press, disarm } = useArmed();
  return (
    <button
      type="button"
      className={`hosted-btn hosted-btn-danger${armed ? ' -armed' : ''}`}
      disabled={busy}
      title={title}
      aria-pressed={armed}
      onClick={() => {
        if (press()) onConfirm();
      }}
      onMouseLeave={disarm}
      onBlur={disarm}
    >
      {armed ? armedLabel : label}
    </button>
  );
}

function ArtifactRow({ artifact, onChanged }: { artifact: Artifact; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const copy = async () => {
    if (!artifact.url) return;
    try {
      await navigator.clipboard.writeText(artifact.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard is permission-gated; failing silently beats an alert.
    }
  };

  return (
    <li className="hosted-row" data-kind="artifact">
      <div className="hosted-row-main">
        {/* An artifact has no process, so it has no status — the rail stays a
            reserved empty column rather than borrowing a mark that would mean
            something else. */}
        <StatusMark status="idle" className="hosted-row-mark" />
        <div className="hosted-row-text">
          <div className="hosted-row-title">
            <span className="hosted-row-name">{artifact.slug}</span>
            <span className="hosted-chip" data-state="public">
              public
            </span>
          </div>
          <div className="hosted-row-meta">
            {formatDate(artifact.created)} · {artifact.files} file
            {artifact.files === 1 ? '' : 's'} · {formatBytes(artifact.bytes)}
          </div>
          <div className="hosted-row-meta hosted-row-mono">
            {artifact.url ?? 'not public yet — publish once to establish the URL'}
          </div>
        </div>
      </div>
      <div className="hosted-actions">
        <a
          className="hosted-btn hosted-btn-primary"
          href={artifact.url ?? '#'}
          target="_blank"
          rel="noopener noreferrer"
          aria-disabled={artifact.url ? undefined : true}
        >
          Open
        </a>
        <button
          type="button"
          className="hosted-btn"
          disabled={!artifact.url}
          onClick={() => void copy()}
        >
          {copied ? 'Copied' : 'Copy link'}
        </button>
        {artifact.versions.length > 0 && (
          <button
            type="button"
            className="hosted-btn"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            Versions ({artifact.versions.length})
          </button>
        )}
        <ArmedDanger
          busy={busy}
          label="Delete"
          armedLabel="Click again — versions go too"
          title={`Unpublish ${artifact.slug}. Its previous versions go too.`}
          onConfirm={() => {
            setBusy(true);
            void hostedApi
              .removeArtifact(artifact.slug)
              .then(onChanged)
              .catch((err) => {
                console.error(err);
                noticeFromError(`Couldn't unpublish ${artifact.slug}.`, err);
              })
              .finally(() => setBusy(false));
          }}
        />
      </div>
      {open && (
        <ul className="hosted-versions">
          {artifact.versions.map((v) => (
            <li key={v.n} className="hosted-version">
              <span className="hosted-version-n">@{v.n}</span>
              <span className="hosted-row-meta">
                {formatDate(v.created)} · {formatBytes(v.bytes)}
              </span>
              <a
                className="hosted-btn hosted-btn-sm"
                href={v.url ?? '#'}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open
              </a>
            </li>
          ))}
          <li className="hosted-version-note">
            @2 is the previous publish, @3 the one before it. Republishing shifts them along.
          </li>
        </ul>
      )}
    </li>
  );
}

/**
 * The app viewer — a full-screen route, NOT a tab.
 *
 * This is the whole point of the feature: looking at an app costs a route you
 * can leave, not a permanent slot in the tab tree. Nothing here stops the app;
 * navigating away is just navigating away, and the process is owned by ptyd
 * either way.
 *
 * `?logs=true` swaps the iframe for the app's own pane terminal — which is
 * literally the app's log, because an app IS a pane underneath.
 */
export function HostedAppView() {
  const { slug } = useParams({ from: '/_app/hosted/a/$slug' });
  const { apps, loading, refresh } = useHosted();
  const navigate = useNavigate();
  const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const [showLogs, setShowLogs] = useState(params?.get('logs') === 'true');
  const app = apps.find((a) => a.slug === slug);
  useDocumentTitle(app ? `muxpad — ${app.name}` : 'muxpad — hosted');

  return (
    <div className="hosted-app-view">
      <header className="hosted-app-bar">
        <button
          type="button"
          className="hosted-btn hosted-btn-quiet"
          onClick={() => void navigate({ to: '/hosted' })}
          aria-label="Back to Hosted"
        >
          ‹ Hosted
        </button>
        <StatusMark status={app ? APP_STATE_STATUS[app.state] : 'idle'} />
        <span className="hosted-app-name">{app?.name ?? slug}</span>
        {app && (
          <span className="hosted-chip" data-state={app.state}>
            {APP_STATE_LABEL[app.state]}
          </span>
        )}
        <span className="hosted-app-spacer" />
        <button
          type="button"
          className={`hosted-btn${showLogs ? ' hosted-btn-primary' : ''}`}
          aria-pressed={showLogs}
          onClick={() => setShowLogs((v) => !v)}
        >
          Logs
        </button>
        {app && app.state !== 'running' && (
          <button
            type="button"
            className="hosted-btn"
            onClick={() => void hostedApi.startApp(app.slug).then(refresh)}
          >
            Start
          </button>
        )}
      </header>
      <div className="hosted-app-body">
        {loading && !app ? (
          <p className="hosted-empty">Loading…</p>
        ) : showLogs ? (
          app?.pane_id ? (
            <Suspense fallback={null}>
              <XtermPane paneId={app.pane_id} foregroundCmd={null} />
            </Suspense>
          ) : (
            <p className="hosted-empty">This app has no process running, so it has no logs yet.</p>
          )
        ) : app ? (
          app.state === 'running' || app.state === 'starting' ? (
            // Same delegation as a web pane: an app you host here is an app you
            // chose to run, and a screen recorder that cannot ask for the screen
            // looks broken rather than restricted. Every item still prompts.
            <iframe
              className="hosted-app-frame"
              src={app.url}
              title={app.name}
              allow="display-capture; microphone; camera; fullscreen; autoplay; clipboard-write"
            />
          ) : (
            <div className="hosted-empty">
              <p className="hosted-empty-line">
                {appDetail(app) ?? `This app is ${APP_STATE_LABEL[app.state]}.`}
              </p>
              <code className="hosted-empty-hint">{app.url}</code>
            </div>
          )
        ) : (
          <p className="hosted-empty">No app called “{slug}”.</p>
        )}
      </div>
    </div>
  );
}
