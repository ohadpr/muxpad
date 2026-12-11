import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RemoteTranscriptRead, TranscriptReadMode } from '../chat/transcript-access.js';
import { LOCAL_NODE_ID, type NodeStore } from '../store/NodeStore.js';
import { HostLink } from './HostLink.js';
import { readNodeTokenFor } from './NodeLinks.js';
import type { HostApi } from './host-api.js';

/**
 * ONE {@link HostLink} PER REMOTE HOST, plus the fan-out the chat socket needs.
 *
 * Separate from `NodeLinks` on purpose: that one owns the `/control` dial used
 * for pane operations and is already load-bearing. This owns the `/link` dial,
 * which carries the host→server traffic (runner frames, chat history) that
 * nothing else can.
 *
 * ── SUBSCRIBERS ARE PER PANE AND REFERENCE-COUNTED ───────────────────────
 * Two browsers on the same remote chat must not make the host tail it twice,
 * and the last one leaving must stop it — otherwise a machine accumulates a
 * poller per chat ever opened. The host's own subscribe is idempotent as a
 * second line of defence, but the count is what makes the UNSUBSCRIBE correct,
 * and that is the half that leaks.
 */

type Sink = (m: {
  paneId: string;
  kind: 'events' | 'title' | 'unavailable';
  phase?: string;
  events?: unknown[];
  title?: string;
  reason?: string;
}) => void;

export interface HostLinksDeps {
  nodes: NodeStore;
  selfUrl: string;
  apiKey: () => string | null;
  /**
   * The scoped allowlist that answers in-pane CLI calls.
   *
   * Optional, and absent means a host's `api` requests are all refused — the
   * safe default, and the one every test that does not care gets.
   */
  hostApi?: HostApi;
  dataDir?: string;
  log?: (line: string) => void;
}

export class HostLinks {
  private readonly links = new Map<string, HostLink>();
  /** paneId → the chat sockets currently rendering it. */
  private readonly sinks = new Map<string, Set<Sink>>();

  constructor(private readonly deps: HostLinksDeps) {}

  /** Open a link to every configured remote host. */
  start(): void {
    this.sync();
  }

  /**
   * Make the links match the nodes table — see NodeLinks.sync for why this
   * exists rather than a restart.
   *
   * A node whose endpoint changed, or whose token was re-minted, is closed and
   * redialled: a link holds its credential from the dial, so a rotated token
   * only takes effect on a new one.
   */
  sync(): void {
    const rows = this.deps.nodes.list().filter((n) => n.id !== LOCAL_NODE_ID && n.endpoint);
    const wanted = new Map<string, { endpoint: string; token: string }>();
    for (const n of rows) {
      const token = readNodeTokenFor(n.id, this.deps.dataDir);
      if (!token) continue; // NodeLinks already marks this `unauthorized`
      wanted.set(n.id, { endpoint: n.endpoint as string, token });
    }
    for (const [id, link] of [...this.links]) {
      const want = wanted.get(id);
      const dialled = link.dialledAt;
      if (want && want.endpoint === dialled.endpoint && want.token === dialled.token) continue;
      link.close();
      this.links.delete(id);
    }
    for (const [id, want] of wanted) {
      if (this.links.has(id)) continue;
      this.openLink(id, want.endpoint, want.token);
      // ── A NEW LINK OBJECT INHERITS THE OLD ONE'S WATCHERS ──────────────
      //
      // `HostLink` replays its own subscriptions across a RECONNECT, which
      // covers a dropped socket. It does not cover being REPLACED: re-point a
      // node's endpoint (or re-mint its token) while somebody is watching a
      // remote chat, and `sync` closes that object and builds a new one whose
      // `subscribed` map is empty. The browser's sink survives here in
      // `sinks`, so nothing re-subscribes and the chat silently stops
      // updating — the same symptom as the reconnect bug, by a different
      // route, which is why the intent is re-stated from the side that owns
      // the watchers.
      for (const paneId of this.sinks.keys())
        if (this.deps.nodes.nodeForPane(paneId) === id)
          this.links.get(id)?.subscribeTranscript(paneId);
    }
  }

  private openLink(nodeId: string, endpoint: string, token: string): void {
    this.links.set(
      nodeId,
      new HostLink({
        nodeId,
        endpoint,
        token,
        selfUrl: this.deps.selfUrl,
        apiKey: this.deps.apiKey,
        onTranscript: (m) => {
          // ── A HOST MAY ONLY SPEAK FOR ITS OWN PANES ──────────────────────
          //
          // This fanned out on the peer-supplied `paneId` alone. The runner
          // channel checks ownership and the API channel checks ownership;
          // this one did not, so while a browser watched a chat on host B,
          // host A could send `transcript/events` naming B's pane and its
          // content would render as that conversation — and a
          // `transcript/title` would be WRITTEN, through applyAiTitle.
          //
          // Forged conversation content is the exact thing the transcript
          // chokepoint exists to prevent, arriving by the one door that was
          // not checked. The principal is the link object, as everywhere else.
          if (this.deps.nodes.nodeForPane(m.paneId) !== nodeId) {
            this.deps.log?.(
              `[hostlink] ${nodeId}: refused a transcript frame for a pane it does not own`,
            );
            return;
          }
          for (const sink of this.sinks.get(m.paneId) ?? []) sink(m);
        },
        // The principal is bound HERE, to the node this server dialled, and
        // the handler cannot be told otherwise — a host names a path, never
        // whose authority to use.
        ...(this.deps.hostApi
          ? {
              // `m.id` travels with it so a connector call can ask THIS host
              // to prove the request is its own — the host signs only for a
              // call it is itself relaying. See HostApi#dispatch.
              onApiRequest: (m) =>
                (this.deps.hostApi as HostApi).handle(nodeId, m.method, m.path, m.body, m.id),
            }
          : {}),
        ...(this.deps.log ? { log: this.deps.log } : {}),
      }),
    );
  }

  /**
   * Ask a named host to prove the call it is relaying is its own.
   *
   * Null when that host has no link here — which is the same answer as "no
   * key over there", and means the same thing downstream: approve once.
   */
  signOrigin(
    nodeId: string,
    callId: string,
    action: string,
    payload: unknown,
  ): Promise<unknown | null> {
    return this.links.get(nodeId)?.signOrigin(callId, action, payload) ?? Promise.resolve(null);
  }

  /** The link that owns this pane, or null when it is local or unreachable. */
  private linkForPane(paneId: string): HostLink | null {
    const nodeId = this.deps.nodes.nodeForPane(paneId);
    if (nodeId === LOCAL_NODE_ID) return null;
    return this.links.get(nodeId) ?? null;
  }

  /**
   * Render this remote chat into `sink` until {@link unwatch}.
   *
   * Returns false when there is no link — the caller then says so rather than
   * showing an empty chat, which is the distinction the `unavailable` message
   * exists for.
   */
  watch(paneId: string, sink: Sink, tailBytes?: number): boolean {
    const link = this.linkForPane(paneId);
    if (!link) return false;
    let set = this.sinks.get(paneId);
    if (!set) {
      set = new Set();
      this.sinks.set(paneId, set);
    }
    set.add(sink);
    // ── SUBSCRIBE FOR EVERY WATCHER, NOT JUST THE FIRST ──────────────────
    //
    // It was the first only, to avoid re-sending the whole history to a reader
    // who already had it. The cost of that was worse than the saving: a second
    // browser opening a remote chat got NO history at all — it joined a live
    // tail and showed an empty or half-empty conversation — because the only
    // thing that would have fetched it was a subscribe nobody was going to
    // send.
    //
    // Re-sending is cheap and harmless: the host's `subscribe` tears down its
    // tail and starts a fresh one (so the history phase comes again), and a
    // chat client dedupes events by id, so the reader who was already there
    // sees nothing happen. Reference counting still does the job it is
    // actually needed for — the UNSUBSCRIBE, which is the half that leaks.
    link.subscribeTranscript(paneId, tailBytes);
    return true;
  }

  unwatch(paneId: string, sink: Sink): void {
    const set = this.sinks.get(paneId);
    if (!set) return;
    set.delete(sink);
    if (set.size > 0) return;
    this.sinks.delete(paneId);
    // Last watcher gone: stop the host tailing a chat nobody is looking at.
    this.linkForPane(paneId)?.unsubscribeTranscript(paneId);
  }

  loadOlder(paneId: string): void {
    this.linkForPane(paneId)?.loadOlderTranscript(paneId);
  }

  /** Is this pane's host reachable right now? For the "not available" notice. */
  isUp(paneId: string): boolean {
    return this.linkForPane(paneId)?.up === true;
  }

  /**
   * Read a bounded window of a remote pane's transcript from the host that
   * owns it. Wired once into `transcript-access.ts` at server boot so every
   * async transcript reader reaches the right machine through the chokepoint.
   */
  readTranscript(req: {
    nodeId: string;
    paneId: string;
    sid?: string | null;
    assistant?: string | null;
    mode: TranscriptReadMode;
    maxBytes: number;
  }): Promise<RemoteTranscriptRead> {
    const link = this.links.get(req.nodeId);
    if (!link)
      return Promise.resolve({ kind: 'unavailable', reason: 'that machine is not connected' });
    return link.readTranscript({
      paneId: req.paneId,
      mode: req.mode,
      maxBytes: req.maxBytes,
      ...(req.sid ? { sid: req.sid } : {}),
      ...(req.assistant ? { assistant: req.assistant } : {}),
    });
  }

  /**
   * Ask EVERY connected host to search its own archive, in parallel.
   *
   * This is the one deliberately cross-host surface, and it is a SERVER
   * capability: the user looking at a search box gets everything, while the
   * in-pane `muxpad search` on any machine still sees only that machine. The
   * two are different paths with different authorisation, which is the whole
   * content of the host-scoping rule.
   *
   * Every host appears in the result, including the ones that failed — a
   * machine that was asleep must not be indistinguishable from a machine with
   * nothing in it.
   */
  async searchHosts(
    q: string,
    opts: { limit: number; role?: string; scope?: { hidePanes: string[] } },
  ): Promise<
    Array<{
      nodeId: string;
      name: string;
      hits: unknown[];
      fallback: boolean;
      error?: string;
    }>
  > {
    const entries = [...this.links.entries()];
    return Promise.all(
      entries.map(async ([nodeId, link]) => {
        const name = this.deps.nodes.get(nodeId)?.name ?? nodeId;
        const r = await link.search(q, opts);
        return 'error' in r
          ? { nodeId, name, hits: [], fallback: false, error: r.error }
          : { nodeId, name, hits: r.hits, fallback: r.fallback };
      }),
    );
  }

  /**
   * Pull a path off a host into a fresh staging dir, for `muxpad publish`.
   *
   * One directory per transfer, named with randomness and created under the
   * data dir: a host that somehow escaped the per-file path check would land
   * somewhere nothing serves, and two publishes at once cannot see each
   * other's files.
   */
  async fetchFromHost(
    nodeId: string,
    path: string,
  ): Promise<{ path: string; dispose: () => void } | { error: string }> {
    const link = this.links.get(nodeId);
    if (!link) return { error: 'that machine is not connected' };
    const root = join(
      this.deps.dataDir ?? tmpdir(),
      'host-staging',
      `${nodeId}-${randomBytes(8).toString('hex')}`,
    );
    return link.fetchPath(path, root);
  }

  stop(): void {
    for (const [, l] of this.links) l.close();
    this.links.clear();
    this.sinks.clear();
  }
}
