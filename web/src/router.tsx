import {
  Link,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  redirect,
} from '@tanstack/react-router';
import { AppLayout } from './components/AppLayout';
import { WorkspaceLayout } from './components/WorkspaceLayout';
import { noticeCaptureNonce } from './lib/slack-notice-diagnostic';
import { ChatListFallback } from './pages/ChatListFallback';
import { RootRedirect } from './pages/RootRedirect';

// Secondary pages are code-split out of the initial entry chunk so cold loads
// into a chat don't download and parse /doc, /apps, /artifacts, /cards,
// /activity, /unread, or /p/$paneId before first paint.
const ActivityView = lazyRouteComponent(() => import('./pages/ActivityView'), 'ActivityView');
const CardsView = lazyRouteComponent(() => import('./pages/CardsView'), 'CardsView');
const DocView = lazyRouteComponent(() => import('./pages/DocView'), 'DocView');
const AppsView = lazyRouteComponent(() => import('./pages/HostedView'), 'AppsView');
const ArtifactsView = lazyRouteComponent(() => import('./pages/HostedView'), 'ArtifactsView');
const HostedAppView = lazyRouteComponent(() => import('./pages/HostedView'), 'HostedAppView');
const PopoutView = lazyRouteComponent(() => import('./pages/PopoutView'), 'PopoutView');
const UnreadView = lazyRouteComponent(() => import('./pages/UnreadView'), 'UnreadView');
const PeerChatView = lazyRouteComponent(() => import('./pages/PeerChatView'), 'PeerChatView');

/**
 * ── AN UNMATCHED PATH IS A PAGE, NOT A MYSTERY ──────────────────────────
 *
 * There was no notFound component, so any path the tree does not match
 * rendered NOTHING — a blank screen whose only identity was the URL in the
 * title bar. That is how two different navigation bugs reached the owner in
 * the same words: "a nonexistent virtual page called src… or about…
 * something". The blankness is what made them indistinguishable from each
 * other and from a crash.
 *
 * Both causes are fixed (lib/mobile-nav caps the history walk;
 * ChatCards refuses a link that resolves to nowhere). This is the net under
 * them, and it earns its keep by naming what happened — a wrong address is a
 * recognisable thing, and one tap gets you out.
 */
function NotFound() {
  const path = typeof window === 'undefined' ? '' : window.location.pathname;
  return (
    <div className="route-missing">
      <p className="route-missing-title">No such page</p>
      {/* The path, because a wrong address is only diagnosable if you can see
          it — and these have twice now been a navigation bug rather than a
          typo. */}
      <p className="route-missing-path">{path}</p>
      <Link className="route-missing-back" to="/">
        Back to muxpad
      </Link>
    </div>
  );
}

const rootRoute = createRootRoute({ notFoundComponent: NotFound });

// Pathless layout: persistent chrome (brand + actions + the tab bar
// when inside a workspace).
const appLayoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: '_app',
  component: AppLayout,
});

// Root: just redirects. On a phone to the chat list (/chats); on desktop to
// the first workspace, or auto-creates one. See lib/mobile-nav.
const rootRedirectRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/',
  component: RootRedirect,
});

// /chats — the phone's root: every workspace and its chats, full screen.
// AppLayout renders the list ITSELF, beside the kept-alive workspace hosts and
// never through this route's Outlet, so the list survives a trip into a chat.
// The component only ever renders where the list is not a destination (desktop,
// an embed), and sends you to `/`.
const chatListRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/chats',
  component: ChatListFallback,
});

// /w/$wsSlug — workspace layout. Loads workspace, redirects to first tab
// when the URL has no tab segment, auto-closes empty workspaces.
const workspaceLayoutRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/w/$wsSlug',
  component: WorkspaceLayout,
});

// /w/$wsSlug/t/$tabSlug — URL segment only. TabView instances are
// mounted by WorkspaceLayout (one per tab, hidden when inactive) so
// xterm / Ink scroll state survives tab switches.
const tabRoute = createRoute({
  getParentRoute: () => workspaceLayoutRoute,
  path: 't/$tabSlug',
  // `?pane=<id>` reflects the ACTIVE pane in single-pane modes (mobile + the
  // desktop 'tabbed' view, where panes read as tabs) so a refresh / shared
  // link / back button lands on the same pane. The split mosaic shows every
  // pane at once, so it ignores this. TabView owns reading + syncing it.
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    pane?: string | undefined;
    // RESTORED AFTER THE TEAM MERGE. The team fork deleted the Slack notice
    // diagnostic with the rest of the personal features, and this field went
    // with it — silently, because the conflict was only on the import line.
    // Unlisted params are DROPPED by validateSearch, so the capture nonce
    // survived exactly until TabView rewrote the search on mount.
    slackNoticeCapture?: string | undefined;
    embed?: '1' | undefined;
    theme?: string | undefined;
  } => ({
    pane: typeof search.pane === 'string' && search.pane ? search.pane : undefined,
    slackNoticeCapture: noticeCaptureNonce(search.slackNoticeCapture),
    // ── `embed` AND `theme` HAVE TO SURVIVE THIS FUNCTION ─────────────────
    // Unlisted params are DROPPED, and TabView rewrites the search on mount
    // to reflect the active pane. So `?embed=1&theme=<id>` lived only until
    // the first render, and any reload of the iframe came back either as the
    // full cockpit (without `embed`) or painted in the peer's own install
    // theme (without `theme`).
    embed: search.embed === '1' ? '1' : undefined,
    theme:
      search.embed === '1' && typeof search.theme === 'string' && search.theme
        ? search.theme
        : undefined,
  }),
  component: () => null,
});

// Pane popout — outside the app layout, renders chromeless.
const popoutPaneRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/p/$paneId',
  component: PopoutView,
});

// Document surface — a note where AI conversations are collapsible blocks.
// Outside the app layout (its own full-screen chrome); theme vars still apply
// since they live on :root in styles.css.
const docRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/doc',
  component: DocView,
});

// /artifacts and /apps — the two hosted surfaces, one entry each.
//
// CHILDREN OF THE APP LAYOUT, not of a workspace. That placement is the
// feature: AppLayout renders its <Outlet/> whenever the URL carries no
// workspace, so these inherit the brand/settings chrome while occupying no
// tab and belonging to no workspace. An app you are looking at is a route you
// can leave — closing it never touches the process, which is owned by ptyd.
//
// They were ONE route called /hosted. The reasoning for splitting them is in
// HostedView; the reasoning for keeping /hosted alive as a redirect is that
// the URL is in transcripts, in published reports and in muscle memory, and a
// 404 on it would teach nothing. It lands on Artifacts because that is the
// half people arrive looking for ("link to the thing I made").
// /cards — every pinned value on the install, across every chat. The fourth
// workspace-less destination, built exactly as Artifacts and Apps are
// (lib/shell-routes). See pages/CardsView for why a card needs a page at all.
// /unread — the rail's Unread view as a real destination, so the rail entry
// can be an anchor. See pages/UnreadView for why the page and the view both
// exist and how they stay the same list.
const unreadRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/unread',
  component: UnreadView,
});

const cardsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/cards',
  component: CardsView,
});

const artifactsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/artifacts',
  component: ArtifactsView,
});

// /activity — recent chats with their last message. The third destination
// that belongs to no workspace, beside Artifacts and Apps and built the same
// way (lib/shell-routes). Reached from the desktop rail's foot; the phone has
// it as a tab of its list instead.
const activityRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/activity',
  component: ActivityView,
});

const appsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/apps',
  component: AppsView,
});

const hostedRedirectRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/hosted',
  beforeLoad: () => {
    throw redirect({ to: '/artifacts', replace: true });
  },
});

// /hosted/a/$slug — one app's web view, full screen. `?logs=true` opens
// straight onto the app's pane terminal (an app IS a pane underneath), so
// "why is this unreachable" is one tap from the list.
const hostedAppRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/hosted/a/$slug',
  validateSearch: (search: Record<string, unknown>): { logs?: boolean | undefined } => ({
    logs: search.logs === true || search.logs === 'true' ? true : undefined,
  }),
  component: HostedAppView,
});

// /peer/$peerId/$tabId — a chat on ANOTHER muxpad instance (federation),
// read-only. See pages/PeerChatView and docs/team/FEDERATION.md.
const peerChatRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: '/peer/$peerId/$tabId',
  component: PeerChatView,
});

const routeTree = rootRoute.addChildren([
  appLayoutRoute.addChildren([
    rootRedirectRoute,
    chatListRoute,
    unreadRoute,
    cardsRoute,
    artifactsRoute,
    appsRoute,
    activityRoute,
    hostedRedirectRoute,
    hostedAppRoute,
    peerChatRoute,
    workspaceLayoutRoute.addChildren([tabRoute]),
  ]),
  popoutPaneRoute,
  docRoute,
]);

export const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
