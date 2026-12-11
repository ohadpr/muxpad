import { useEffect, useState } from 'react';
import { SecretRequestCard, type SecretRequestView } from './SecretRequestCard';

/**
 * Watches for a secret request raised BY THIS CHAT, and draws the box.
 *
 * Polled rather than pushed, for the same reason the Slack approval alert is:
 * the request lives in the server's memory, not in the database, so there is
 * no row to emit an event about — and the thing waiting on the other end is a
 * person who has gone to find a password, on a scale where five seconds is
 * nothing. See routes/secrets.ts.
 *
 * PER PANE, and only the ACTIVE one. The card is a form that takes the caret;
 * drawing it in a chat the user is not looking at would steal focus from the
 * one they are, and drawing it in every pane at once would ask the same
 * question four times.
 */
export function SecretRequests({ paneId, active }: { paneId: string; active: boolean }) {
  const [request, setRequest] = useState<SecretRequestView | null>(null);

  useEffect(() => {
    if (!active) {
      setRequest(null);
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const r = await fetch(`/api/secrets/requests?pane=${encodeURIComponent(paneId)}`, {
          cache: 'no-store',
        });
        if (!r.ok) throw new Error('no');
        const body = (await r.json()) as { requests?: SecretRequestView[] };
        const mine = (body.requests ?? []).find((x) => x.state === 'pending') ?? null;
        if (live) setRequest(mine);
      } catch {
        // A server that cannot answer is not a reason to draw a password
        // field, and not a reason to shout: this is a background poll for a
        // thing that is usually absent.
        if (live) setRequest(null);
      } finally {
        if (live && document.visibilityState !== 'hidden')
          timer = setTimeout(() => void poll(), 5000);
      }
    };
    void poll();
    const onVisible = () => {
      if (live && document.visibilityState !== 'hidden') void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [paneId, active]);

  if (!request) return null;
  return <SecretRequestCard key={request.id} request={request} onDone={() => setRequest(null)} />;
}
