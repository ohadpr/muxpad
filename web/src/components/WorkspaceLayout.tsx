import { useNavigate, useRouterState } from '@tanstack/react-router';
import { type ReactNode, useEffect, useState } from 'react';
import { api } from '../api';
import { HOUSE_CHAT_CREATE } from '../lib/agent-backend';
import { getLastTabSlug } from '../lib/last-visited';
import { tabUrlIsDead } from '../lib/stale-tab-url';
import {
  KeepAliveTabContext,
  forgetTab,
  holdTab,
  registerTab,
  touchTab,
  useKeptTabs,
} from '../lib/tab-keepalive';
import { TabView } from '../pages/TabView';
import { freshTabs, refreshTabs, useTabs } from '../tabs';
import { refreshWorkspaces, useWorkspaces } from '../workspaces';

export interface WorkspaceShellProps {
  wsSlug: string;
  isActive: boolean;
}

/**
 * One workspace's tab host. Mounted by AppLayout for every visited
 * workspace (hidden when inactive) so xterm state survives workspace
 * switches as well as tab switches.
 */
export function WorkspaceShell({ wsSlug, isActive }: WorkspaceShellProps) {
  const navigate = useNavigate();
  const { workspaces } = useWorkspaces();
  const workspace = workspaces.find((w) => w.slug === wsSlug);
  const { tabs } = useTabs(workspace?.id ?? '');
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isExactWorkspacePath = pathname === `/w/${wsSlug}`;
  const urlTabSlug =
    isActive && pathname.startsWith(`/w/${wsSlug}/t/`)
      ? (pathname.match(/^\/w\/[^/]+\/t\/([^/]+)/)?.[1] ?? null)
      : null;
  const [lastTabSlug, setLastTabSlug] = useState<string | null>(null);
  const shownTabSlug = urlTabSlug ?? lastTabSlug;

  useEffect(() => {
    if (urlTabSlug) setLastTabSlug(urlTabSlug);
  }, [urlTabSlug]);

  // Which visited tabs stay mounted behind the active one: every terminal /
  // held tab, plus the most recently active chats globally (lib/tab-keepalive).
  // Replaces the unbounded `visitedTabSlugs` Set that kept every visited chat's
  // DOM and `/ws/chat` socket alive for the life of the page.
  const keptTabIds = useKeptTabs();

  // Recovery for a URL that points INSIDE a hidden system container.
  //
  // Hidden workspaces are filtered out of every navigator, so landing in one
  // leaves the user in a workspace the sidebar cannot show, with no way back
  // except the browser's back button. Nothing in the UI links there — but a
  // PUSHED NOTIFICATION can: the pane notifier builds `/w/:ws/t/:tab` from the
  // pane that rang, and an APP whose supervisor gave up is exactly such a pane
  // (its pane lives in the hidden apps container). Tapping "could not be
  // restarted" would have dropped the user into limbo instead of the one screen
  // that can actually fix it. Send them to Apps, which owns that app — it was
  // the undivided Hosted page until that became two destinations, and the half
  // with the start/stop controls is the one that can fix this.
  useEffect(() => {
    if (!isActive || !workspace?.hidden) return;
    void navigate({ to: '/apps', replace: true });
  }, [isActive, workspace, navigate]);

  // Recovery for a stale tab URL — a reload (or a PWA restoring its last URL)
  // can land on /w/:ws/t/:tab where the tab no longer exists (deleted from
  // another device). The tabs.map render below would then match nothing and the
  // user gets a permanent blank screen with no way out, so this bounces to the
  // workspace root, where the redirect effect below picks a valid tab.
  //
  // ─── IT USED TO FIRE ON TABS THAT EXISTED ────────────────────────────────
  // Reported as "starting a new chat doesn't go to it": the chat was always
  // created, and you were always put back on the one you came from. Measured
  // 4 of 6 clicks, and 6 of 6 once console logging shifted the timing.
  //
  // The freshness guard was `tabs.length !== workspace.tab_count` — two numbers
  // from two DIFFERENT endpoints that refresh independently. Creating a chat
  // moves them one at a time: `insertTabRow` makes the list N+1 while the
  // workspace rollup still says N, then `refreshWorkspaces` makes the count N+1
  // too. If the list is momentarily stale when that second update lands — a 5s
  // poll already in flight when the optimistic row went in — the two numbers
  // agree while the list does not contain the tab you are standing on, the
  // guard passes, and this bounces you off a tab that exists. The workspace
  // root then redirects to your last-visited tab, which is the one you just
  // left. Hence: chat created, and you never see it.
  //
  // So it no longer infers freshness from a count. It ASKS — `freshTabs` serves
  // the cache when the cache is actually fresh and fetches when it is not, which
  // is the question this guard was trying to approximate. A tab that is really
  // gone still bounces, one refresh later than before; a tab that exists never
  // does, which is the half that was broken.
  useEffect(() => {
    if (!isActive || !workspace || !urlTabSlug) return;
    if (tabs.some((t) => t.slug === urlTabSlug)) return;
    let cancelled = false;
    void (async () => {
      // Re-ask the server before doing anything irreversible to the URL. The
      // await is also what makes this safe against its own trigger: a create
      // that has not finished reconciling resolves here as "present".
      const confirmed = await freshTabs(workspace.id).catch(() => null);
      if (cancelled) return;
      if (!tabUrlIsDead({ urlTabSlug, cached: tabs, confirmed })) return;
      void navigate({ to: '/w/$wsSlug', params: { wsSlug }, replace: true });
    })();
    return () => {
      cancelled = true;
    };
  }, [isActive, workspace, urlTabSlug, tabs, wsSlug, navigate]);

  useEffect(() => {
    if (!isActive || !workspace) return;
    if (!isExactWorkspacePath) return;
    if (tabs.length === 0) return;
    if (tabs.length !== workspace.tab_count) return;
    const storedSlug = getLastTabSlug(wsSlug);
    const target = (storedSlug && tabs.find((t) => t.slug === storedSlug)) || tabs[0]!;
    const search = Object.fromEntries(new URLSearchParams(window.location.search).entries());
    void navigate({
      to: '/w/$wsSlug/t/$tabSlug',
      params: { wsSlug, tabSlug: target.slug },
      search,
      replace: true,
    });
  }, [isActive, workspace, tabs, isExactWorkspacePath, wsSlug, navigate]);

  if (!workspace) {
    return isActive ? <div className="workspace-loading">loading…</div> : null;
  }

  if (isActive && isExactWorkspacePath && tabs.length === 0 && workspace.tab_count === 0) {
    return (
      <div className="workspace-empty">
        <p>{workspace.name} has no tabs yet.</p>
        <button
          type="button"
          className="btn btn-primary"
          onClick={async () => {
            try {
              // Tabs-first: the server creates the tab with its single
              // full-size pane atomically. Same HOUSE_CHAT_CREATE as every
              // other "+ New tab" — this button is worded identically to the
              // sidebar's, so it must not quietly create something else.
              const t = await api.createTab(workspace.id, { ...HOUSE_CHAT_CREATE });
              await refreshTabs(workspace.id);
              void navigate({
                to: '/w/$wsSlug/t/$tabSlug',
                params: { wsSlug, tabSlug: t.slug },
                replace: true,
              });
            } catch (err) {
              console.error('createTab failed', err);
            }
          }}
        >
          + New tab
        </button>
        <button
          type="button"
          className="workspace-empty-close"
          onClick={async () => {
            try {
              await api.deleteWorkspace(workspace.id);
            } catch (err) {
              console.error('deleteWorkspace failed', err);
            }
            await refreshWorkspaces();
            void navigate({ to: '/' });
          }}
        >
          or close this workspace
        </button>
      </div>
    );
  }

  if (!shownTabSlug) {
    return isActive ? <div className="workspace-loading">loading…</div> : null;
  }

  return (
    <div className="workspace-tabs-host">
      {tabs.map((t) => {
        const tabActive = isActive && t.slug === shownTabSlug;
        // Render the active tab synchronously on THIS commit, before
        // KeptTabSlot's passive effect records it in the keep-alive LRU —
        // preserving the zero-blank-frame mount on first visit and tab switch.
        if (!tabActive && !keptTabIds.has(t.id)) return null;
        return (
          <KeptTabSlot key={t.id} tabId={t.id} active={tabActive} blocked={t.status === 'blocked'}>
            <TabView wsSlug={wsSlug} tabSlug={t.slug} isActive={tabActive} />
          </KeptTabSlot>
        );
      })}
    </div>
  );
}

/**
 * One mounted tab slot. Registers the tab with the global keep-alive LRU for
 * its lifetime, promotes it to most-recent whenever it becomes active, and
 * holds it mounted while its status rollup is `blocked` (approval, question,
 * BEL, or a crashed app waiting on the user). Unmounting — eviction or
 * deletion — forgets it.
 */
function KeptTabSlot({
  tabId,
  active,
  blocked,
  children,
}: {
  tabId: string;
  active: boolean;
  blocked: boolean;
  children: ReactNode;
}) {
  useEffect(() => {
    registerTab(tabId);
    return () => forgetTab(tabId);
  }, [tabId]);
  useEffect(() => {
    if (active) touchTab(tabId);
  }, [active, tabId]);
  useEffect(() => (blocked ? holdTab(tabId, 'blocked') : undefined), [blocked, tabId]);
  return (
    <div className="workspace-tab-slot" hidden={!active} aria-hidden={!active}>
      <KeepAliveTabContext.Provider value={tabId}>{children}</KeepAliveTabContext.Provider>
    </div>
  );
}

/** Route placeholder — shells are mounted by AppLayout. */
export function WorkspaceLayout() {
  return null;
}
