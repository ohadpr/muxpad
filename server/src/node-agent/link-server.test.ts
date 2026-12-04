import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { decodeLink } from './link-protocol.js';
import { LinkServer, MAX_TRANSCRIPT_READ_BYTES, linkUpgradeKind } from './link-server.js';

/** A WebSocket stand-in: readyState OPEN, records sends, can fire events. */
class FakeWs extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  send(d: string) {
    this.sent.push(d);
  }
  close(code?: number, reason?: string) {
    this.closedWith = {
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
    };
    this.readyState = 3;
    this.emit('close');
  }
}

const build = () => {
  const ptyd = new FakeWs();
  const tails: Array<{
    sid: string;
    start: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    loadOlder: ReturnType<typeof vi.fn>;
    sink: unknown;
  }> = [];
  const srv = new LinkServer({
    connectPtyd: () => ptyd as never,
    makeTail: (sid, _a, sink) => {
      const t = { sid, start: vi.fn(), close: vi.fn(), loadOlder: vi.fn(), sink };
      tails.push(t);
      return t as never;
    },
    log: () => {},
  });
  const link = new FakeWs();
  srv.attachLink(link as never);
  const up = () => link.sent.map((s) => decodeLink(s));
  return { srv, link, ptyd, tails, up };
};

describe('routing an upgrade', () => {
  it('knows the link from a runner, and rejects anything else', () => {
    expect(linkUpgradeKind('/link')).toEqual({ kind: 'link' });
    expect(linkUpgradeKind('/ws/agent-runner/01ABC')).toEqual({ kind: 'runner', paneId: '01ABC' });
    for (const p of [
      '/',
      '/control',
      '/pty/x',
      '/ws/agent-runner/',
      '/ws/agent-runner/a/b',
      '/link/x',
    ]) {
      expect(linkUpgradeKind(p), p).toBe(null);
    }
  });
});

describe('the ptyd channel is a passthrough', () => {
  it('forwards both directions verbatim, so ptyd never learns of a network', () => {
    const h = build();
    h.link.emit('message', JSON.stringify({ ch: 'ptyd', payload: '{"t":"req","id":1}' }));
    expect(h.ptyd.sent).toEqual(['{"t":"req","id":1}']);
    h.ptyd.emit('message', Buffer.from('{"t":"res","id":1}'));
    expect(h.up()).toContainEqual({ ch: 'ptyd', payload: '{"t":"res","id":1}' });
  });
});

describe('the runner channel', () => {
  it('announces an attach, relays frames up, and announces detach', () => {
    const h = build();
    const r = new FakeWs();
    h.srv.attachRunner('p1', r as never);
    expect(h.up()).toContainEqual({ ch: 'runner', op: 'attached', paneId: 'p1' });
    r.emit('message', Buffer.from(JSON.stringify({ t: 'turn-start' })));
    expect(h.up()).toContainEqual({
      ch: 'runner',
      op: 'frame',
      paneId: 'p1',
      frame: { t: 'turn-start' },
    });
    r.close();
    expect(h.up()).toContainEqual({ ch: 'runner', op: 'detached', paneId: 'p1' });
  });

  it('writes a server send down to the right runner only', () => {
    const h = build();
    const a = new FakeWs();
    const b = new FakeWs();
    h.srv.attachRunner('pa', a as never);
    h.srv.attachRunner('pb', b as never);
    h.link.emit(
      'message',
      JSON.stringify({ ch: 'runner', op: 'frame', paneId: 'pa', frame: { t: 'send', text: 'hi' } }),
    );
    expect(a.sent).toEqual([JSON.stringify({ t: 'send', text: 'hi' })]);
    expect(b.sent).toEqual([]);
  });

  it('NEWEST WINS, closing the old one 4001', () => {
    // A respawn can connect before the old socket's close fires; two runners
    // trading the registration would strobe the chat's status forever.
    const h = build();
    const old = new FakeWs();
    const next = new FakeWs();
    h.srv.attachRunner('p1', old as never);
    h.srv.attachRunner('p1', next as never);
    expect(old.closedWith?.code).toBe(4001);
    expect(h.srv.stats().runners).toBe(1);
  });

  it('a DISPLACED runner closing does not report a detach', () => {
    // Its successor is live; a detach would deregister the wrong thing.
    const h = build();
    const old = new FakeWs();
    h.srv.attachRunner('p1', old as never);
    h.srv.attachRunner('p1', new FakeWs() as never);
    const detaches = h.up().filter((m) => m && 'op' in m && m.op === 'detached');
    expect(detaches).toEqual([]);
  });

  it('a malformed frame is dropped, not relayed', () => {
    const h = build();
    const r = new FakeWs();
    h.srv.attachRunner('p1', r as never);
    r.emit('message', Buffer.from('not json'));
    expect(h.up().filter((m) => m && 'op' in m && m.op === 'frame')).toEqual([]);
  });

  it('re-announces every runner when the server reconnects', () => {
    const h = build();
    h.srv.attachRunner('p1', new FakeWs() as never);
    const link2 = new FakeWs();
    h.srv.attachLink(link2 as never);
    expect(link2.sent.map((s) => decodeLink(s))).toContainEqual({
      ch: 'runner',
      op: 'attached',
      paneId: 'p1',
    });
  });
});

/**
 * ── THE SID COMES FROM THE RUNNER'S OWN HELLO ────────────────────────────
 * The only place a fresh chat's session id exists before anything is written,
 * and the server cannot supply it: every path that records a sid (register,
 * /hook, hello) travels host→server.
 */
describe('learning the session id', () => {
  it('snoops hello, so a transcript subscribe can resolve the pane', () => {
    const h = build();
    const r = new FakeWs();
    h.srv.attachRunner('p1', r as never);
    // Before the hello there is nothing to tail.
    h.link.emit('message', JSON.stringify({ ch: 'transcript', op: 'subscribe', paneId: 'p1' }));
    expect(h.up()).toContainEqual({
      ch: 'transcript',
      op: 'unavailable',
      paneId: 'p1',
      reason: 'this machine is not running that chat',
    });
    r.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 's-1', backend: 'claude' })));
    h.link.emit('message', JSON.stringify({ ch: 'transcript', op: 'subscribe', paneId: 'p1' }));
    expect(h.tails).toHaveLength(1);
    expect(h.tails[0]?.start).toHaveBeenCalled();
  });

  it('a hello with a NEW sid re-tails, or the chat shows the old conversation', () => {
    const h = build();
    const r = new FakeWs();
    h.srv.attachRunner('p1', r as never);
    r.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 's-1' })));
    h.link.emit('message', JSON.stringify({ ch: 'transcript', op: 'subscribe', paneId: 'p1' }));
    expect(h.tails).toHaveLength(1);
    r.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 's-2' })));
    expect(h.tails).toHaveLength(2); // re-subscribed onto the new session
    expect(h.tails[0]?.close).toHaveBeenCalled();
  });
});

describe('the transcript channel', () => {
  it('pushes the tail’s events and title up', () => {
    const h = build();
    const r = new FakeWs();
    h.srv.attachRunner('p1', r as never);
    r.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 's-1' })));
    h.link.emit('message', JSON.stringify({ ch: 'transcript', op: 'subscribe', paneId: 'p1' }));
    const sink = h.tails[0]?.sink as {
      onEvents: (e: unknown[], p: string) => void;
      onTitle: (t: string) => void;
    };
    sink.onEvents([{ id: 'e1' }], 'history');
    sink.onTitle('T');
    expect(h.up()).toContainEqual({
      ch: 'transcript',
      op: 'events',
      paneId: 'p1',
      phase: 'history',
      events: [{ id: 'e1' }],
    });
    expect(h.up()).toContainEqual({ ch: 'transcript', op: 'title', paneId: 'p1', title: 'T' });
  });

  it('drops every subscription when the link closes', () => {
    // They belonged to a server that is no longer listening; it re-subscribes
    // for whatever is still being viewed.
    const h = build();
    const r = new FakeWs();
    h.srv.attachRunner('p1', r as never);
    r.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 's-1' })));
    h.link.emit('message', JSON.stringify({ ch: 'transcript', op: 'subscribe', paneId: 'p1' }));
    expect(h.srv.stats().subscriptions).toBe(1);
    h.link.close();
    expect(h.srv.stats().subscriptions).toBe(0);
  });
});

/**
 * ── A RUNNER SAYS HELLO ONCE ─────────────────────────────────────────────
 * If the server restarts afterwards, the runner's socket to the HOST never
 * dropped, so it has no reason to send another. Without a replay the server
 * registers a runner it knows nothing about — no session id — and the chat
 * view spins on "Starting…" forever over a runner that is attached and
 * answering. That is precisely what happened.
 */
describe('reconnect replays the hello', () => {
  it('re-announces AND re-sends the hello to a new server', () => {
    const h = build();
    const r = new FakeWs();
    h.srv.attachRunner('p1', r as never);
    r.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 's-1', backend: 'claude' })));
    const link2 = new FakeWs();
    h.srv.attachLink(link2 as never);
    const msgs = link2.sent.map((s) => decodeLink(s));
    expect(msgs).toContainEqual({ ch: 'runner', op: 'attached', paneId: 'p1' });
    expect(msgs).toContainEqual({
      ch: 'runner',
      op: 'frame',
      paneId: 'p1',
      frame: { t: 'hello', sid: 's-1', backend: 'claude' },
    });
    // …and in that order, so the far side has a relay to receive it.
    const iAttach = msgs.findIndex((m) => m && 'op' in m && m.op === 'attached');
    const iHello = msgs.findIndex((m) => m && 'op' in m && m.op === 'frame');
    expect(iAttach).toBeLessThan(iHello);
  });

  it('forgets the hello when the runner goes, so a stale one is never replayed', () => {
    const h = build();
    const r = new FakeWs();
    h.srv.attachRunner('p1', r as never);
    r.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 's-1' })));
    r.close();
    const link2 = new FakeWs();
    h.srv.attachLink(link2 as never);
    expect(link2.sent.map((s) => decodeLink(s))).toEqual([]);
  });
});

describe('bounded transcript reads', () => {
  const buildWithReader = (
    readTranscript: NonNullable<ConstructorParameters<typeof LinkServer>[0]['readTranscript']>,
  ) => {
    const ptyd = new FakeWs();
    const srv = new LinkServer({
      connectPtyd: () => ptyd as never,
      makeTail: () => ({ start: vi.fn(), close: vi.fn(), loadOlder: vi.fn() }) as never,
      readTranscript,
      log: () => {},
    });
    const link = new FakeWs();
    srv.attachLink(link as never);
    const up = () => link.sent.map((s) => decodeLink(s));
    return { srv, link, up };
  };

  it('prefers the snooped runner hello sid and clamps maxBytes', () => {
    const calls: Array<{ sid: string; assistant: string; mode: string; maxBytes: number }> = [];
    const h = buildWithReader((sid, assistant, mode, maxBytes) => {
      calls.push({ sid, assistant, mode, maxBytes });
      return { kind: 'lines', lines: ['{"kind":"user","text":"hi"}'], complete: true };
    });
    const r = new FakeWs();
    h.srv.attachRunner('p1', r as never);
    r.emit(
      'message',
      Buffer.from(JSON.stringify({ t: 'hello', sid: 'live-sid', backend: 'codex' })),
    );

    h.link.emit(
      'message',
      JSON.stringify({
        ch: 'transcript',
        op: 'read',
        id: 'req-1',
        paneId: 'p1',
        mode: 'tail',
        maxBytes: MAX_TRANSCRIPT_READ_BYTES * 10,
        sid: 'stale-db-sid',
        assistant: 'claude',
      }),
    );

    expect(calls).toEqual([
      { sid: 'live-sid', assistant: 'codex', mode: 'tail', maxBytes: MAX_TRANSCRIPT_READ_BYTES },
    ]);
    expect(h.up()).toContainEqual({
      ch: 'transcript',
      op: 'lines',
      id: 'req-1',
      paneId: 'p1',
      assistant: 'codex',
      lines: ['{"kind":"user","text":"hi"}'],
      complete: true,
    });
  });

  it('falls back to the server-supplied sid for a cold chat with no live runner', () => {
    const calls: Array<{ sid: string; assistant: string; mode: string; maxBytes: number }> = [];
    const h = buildWithReader((sid, assistant, mode, maxBytes) => {
      calls.push({ sid, assistant, mode, maxBytes });
      return {
        kind: 'lines',
        lines: ['head-line'],
        tailLines: ['tail-line'],
        complete: false,
      };
    });

    h.link.emit(
      'message',
      JSON.stringify({
        ch: 'transcript',
        op: 'read',
        id: 'req-2',
        paneId: 'p-cold',
        mode: 'both',
        maxBytes: 4096,
        sid: 'cold-sid-123',
        assistant: 'claude',
      }),
    );

    expect(calls).toEqual([
      { sid: 'cold-sid-123', assistant: 'claude', mode: 'both', maxBytes: 4096 },
    ]);
    expect(h.up()).toContainEqual({
      ch: 'transcript',
      op: 'lines',
      id: 'req-2',
      paneId: 'p-cold',
      assistant: 'claude',
      lines: ['head-line'],
      tailLines: ['tail-line'],
      complete: false,
    });
  });

  it('refuses path-traversal fallback sids and answers absent when no session is known', () => {
    const read = vi.fn(() => ({ kind: 'absent' as const }));
    const h = buildWithReader(read);

    h.link.emit(
      'message',
      JSON.stringify({
        ch: 'transcript',
        op: 'read',
        id: 'req-bad',
        paneId: 'p1',
        mode: 'tail',
        maxBytes: 1024,
        sid: '../../etc/passwd',
      }),
    );
    expect(h.up()).toContainEqual({
      ch: 'transcript',
      op: 'read-error',
      id: 'req-bad',
      paneId: 'p1',
      reason: 'invalid session id',
    });

    h.link.emit(
      'message',
      JSON.stringify({
        ch: 'transcript',
        op: 'read',
        id: 'req-none',
        paneId: 'p1',
        mode: 'head',
        maxBytes: 1024,
      }),
    );
    expect(h.up()).toContainEqual({
      ch: 'transcript',
      op: 'absent',
      id: 'req-none',
      paneId: 'p1',
    });
    expect(read).not.toHaveBeenCalled();
  });
});

describe('sid rotation re-tailing', () => {
  it('does not leak a tail for an unsubscribed pane that rotates its sid while another pane is viewed', () => {
    const h = build();
    const viewed = new FakeWs();
    const unviewed = new FakeWs();
    h.srv.attachRunner('p-viewed', viewed as never);
    h.srv.attachRunner('p-other', unviewed as never);
    viewed.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 'sid-a1' })));
    unviewed.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 'sid-b1' })));

    // Server subscribes ONLY to p-viewed.
    h.link.emit(
      'message',
      JSON.stringify({ ch: 'transcript', op: 'subscribe', paneId: 'p-viewed' }),
    );
    expect(h.srv.stats().subscriptions).toBe(1);

    // Unviewed pane rotates its session id (/clear or resume fallback).
    // Must NOT start a tail for p-other, because the server never subscribed
    // to it and will never send an unsubscribe.
    unviewed.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 'sid-b2' })));
    expect(h.srv.stats().subscriptions).toBe(1);
    expect(h.tails).toHaveLength(1);

    // Viewed pane rotating its own sid STILL re-tails onto the new sid.
    viewed.emit('message', Buffer.from(JSON.stringify({ t: 'hello', sid: 'sid-a2' })));
    expect(h.srv.stats().subscriptions).toBe(1);
    expect(h.tails).toHaveLength(2);
    expect(h.tails.at(-1)?.sid).toBe('sid-a2');
  });
});
