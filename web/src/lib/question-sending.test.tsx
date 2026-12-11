import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuestionCard } from '../components/ChatTranscript';
import {
  SENDING_TIMEOUT_MS,
  cardKey,
  emptySending,
  expire,
  markSending,
  settled,
} from './question-sending';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * A DISMISS THAT NOBODY CONFIRMS MUST LEAVE THE CARD ON SCREEN.
 *
 * The first cut removed the card on click. A runner on an older build ignores
 * the `dismiss` frame, so that hid a question the worker was still blocked on
 * — a silently stuck worker, for every pane not yet respawned. The card now
 * goes only on the server's done frame, which a runner sends only once it has
 * really resolved the call.
 */
const wq = {
  qid: 'q1',
  questions: [
    {
      header: 'DB',
      question: 'Which database?',
      multiSelect: false,
      options: [{ label: 'Postgres' }, { label: 'SQLite' }],
    },
  ],
  from: { paneId: 'worker', tabId: 't', name: 'schema worker' },
};
const KEY = cardKey('q1', 'worker');

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
});

/**
 * The ChatPane loop in miniature: the card list and the sending state, with
 * the card's buttons wired to the same reducers ChatPane uses, and a `sent`
 * log standing in for the socket.
 */
function harness() {
  let cards = [wq];
  let state = emptySending();
  const sent: unknown[] = [];
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const render = () =>
    act(() => {
      root?.render(
        cards.map((c) => (
          <QuestionCard
            key={c.qid}
            pending={c}
            from={c.from}
            onAnswer={vi.fn()}
            onDismiss={() => {
              sent.push({ t: 'dismiss', qid: c.qid, pane: c.from.paneId });
              state = markSending(state, cardKey(c.qid, c.from.paneId), 'dismiss', Date.now());
              render();
            }}
            sending={state.sending[cardKey(c.qid, c.from.paneId)]?.kind ?? null}
            unconfirmed={state.unconfirmed[cardKey(c.qid, c.from.paneId)] ?? null}
          />
        )),
      );
    });
  render();
  return {
    host: host as HTMLElement,
    sent,
    /** The server's `worker-question-done`. */
    done() {
      cards = cards.filter((c) => !(c.qid === 'q1' && c.from.paneId === 'worker'));
      state = settled(state, KEY);
      render();
    },
    tick(now: number) {
      state = expire(state, now);
      render();
    },
  };
}

describe('dismissing a routed question', () => {
  it('with no confirmation, the card STAYS — disabled and saying so — and nothing claims it closed', () => {
    const h = harness();
    const dismiss = h.host.querySelector('.chat-question-dismiss') as HTMLButtonElement;
    act(() => dismiss.click());
    expect(h.sent).toEqual([{ t: 'dismiss', qid: 'q1', pane: 'worker' }]);
    // Still on screen: the worker may well still be blocked on it.
    const card = h.host.querySelector('.chat-question') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.getAttribute('aria-busy')).toBe('true');
    expect(dismiss.textContent).toBe('Dismissing…');
    expect(dismiss.disabled).toBe(true);
    for (const b of h.host.querySelectorAll<HTMLButtonElement>('.chat-question-option'))
      expect(b.disabled).toBe(true);
  });

  it('an unconfirmed dismissal gives the controls back with a note, card still there', () => {
    const h = harness();
    act(() => (h.host.querySelector('.chat-question-dismiss') as HTMLButtonElement).click());
    h.tick(Date.now() + SENDING_TIMEOUT_MS + 1);
    expect(h.host.querySelector('.chat-question')).not.toBeNull();
    expect(h.host.querySelector('.chat-question-note')?.textContent).toMatch(/didn’t confirm/);
    const opt = h.host.querySelector('.chat-question-option') as HTMLButtonElement;
    expect(opt.disabled).toBe(false);
  });

  it('the card goes only when the server confirms', () => {
    const h = harness();
    act(() => (h.host.querySelector('.chat-question-dismiss') as HTMLButtonElement).click());
    expect(h.host.querySelector('.chat-question')).not.toBeNull();
    h.done();
    expect(h.host.querySelector('.chat-question')).toBeNull();
  });
});

describe('the sending reducers', () => {
  it('expire only what is past the timeout', () => {
    let s = markSending(emptySending(), 'a', 'dismiss', 0);
    s = markSending(s, 'b', 'answer', 5_000);
    s = expire(s, SENDING_TIMEOUT_MS);
    expect(Object.keys(s.sending)).toEqual(['b']);
    expect(s.unconfirmed).toEqual({ a: 'dismiss' });
  });

  it('a re-send clears the old note; a confirmation clears both', () => {
    let s = expire(markSending(emptySending(), 'a', 'dismiss', 0), SENDING_TIMEOUT_MS);
    s = markSending(s, 'a', 'answer', SENDING_TIMEOUT_MS);
    expect(s.unconfirmed).toEqual({});
    expect(settled(s, 'a')).toEqual(emptySending());
  });

  it('keys own and routed cards apart', () => {
    expect(cardKey('q')).not.toBe(cardKey('q', 'worker'));
  });
});
