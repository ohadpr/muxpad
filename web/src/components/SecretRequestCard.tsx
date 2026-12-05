import { useEffect, useId, useRef, useState } from 'react';
import './SecretRequestCard.css';

/**
 * ── THE BOX A CHAT RAISES INSTEAD OF ASKING YOU TO PASTE ────────────────
 *
 * An agent that needs an API key used to say "paste it here", and the key
 * went into a message — into the transcript, the archive, the search index
 * and every backup, on a machine whose whole job is keeping transcripts.
 *
 * `muxpad secret ask NAME` raises this instead. What you type goes from this
 * field to the server and onto disk. It does not pass through the agent, it
 * is not a chat message, and the model never sees it. The agent is told one
 * thing: that it was saved.
 *
 * THE INPUT IS A REAL PASSWORD FIELD, not a text input with a mask: the
 * browser's own autofill, the password manager, and "reveal" all work, and
 * the value is kept out of the accessibility tree the way every other
 * password on the machine is.
 */
export interface SecretRequestView {
  id: string;
  pane: string;
  name: string;
  why: string;
  state: 'pending' | 'saved' | 'declined' | 'expired';
}

export function SecretRequestCard({
  request,
  onDone,
}: {
  request: SecretRequestView;
  onDone: () => void;
}) {
  const [value, setValue] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fieldId = useId();
  const noteId = useId();
  const field = useRef<HTMLInputElement>(null);

  // Focus it. A box that appears and does not take the caret is a box you
  // have to notice, aim at and click — three steps for a thing the chat is
  // blocked on.
  useEffect(() => {
    field.current?.focus();
  }, []);

  const send = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    try {
      const r = await fetch(`/api/secrets/requests/${request.id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
      });
      if (!r.ok) {
        const e = (await r.json().catch(() => null)) as { error?: { message?: string } } | null;
        setError(e?.error?.message ?? 'that did not save');
        return;
      }
      // CLEARED BEFORE THE PARENT UNMOUNTS US. React keeps state around for a
      // beat, and the one piece of state here is the thing we are trying not
      // to leave lying about.
      setValue('');
      setNote('');
      onDone();
    } catch {
      setError('the server did not answer');
    } finally {
      setBusy(false);
    }
  };

  return (
    <output className="secret-ask" aria-live="polite">
      <div className="secret-ask__head">
        <span className="secret-ask__lock" aria-hidden="true">
          🔑
        </span>
        <div>
          <p className="secret-ask__title">
            This chat needs <code>{request.name}</code>
          </p>
          {request.why ? <p className="secret-ask__why">{request.why}</p> : null}
        </div>
      </div>
      <form
        className="secret-ask__form"
        onSubmit={(e) => {
          e.preventDefault();
          if (value) void send({ value, note });
        }}
      >
        <label className="secret-ask__label" htmlFor={fieldId}>
          Value
        </label>
        <input
          id={fieldId}
          ref={field}
          className="secret-ask__input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="paste it here — it never enters the chat"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          disabled={busy}
        />
        <label className="secret-ask__label" htmlFor={noteId}>
          Note <span className="secret-ask__hint">(optional, not secret)</span>
        </label>
        <input
          id={noteId}
          className="secret-ask__input secret-ask__input--note"
          type="text"
          placeholder="which account is this?"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          disabled={busy}
        />
        {error ? <p className="secret-ask__error">{error}</p> : null}
        <div className="secret-ask__row">
          <button type="submit" className="secret-ask__save" disabled={busy || !value}>
            Save
          </button>
          <button
            type="button"
            className="secret-ask__decline"
            disabled={busy}
            onClick={() => void send({ decline: true })}
          >
            Not now
          </button>
          <span className="secret-ask__foot">
            Goes straight to this machine. Not a message, not sent to the model.
          </span>
        </div>
      </form>
    </output>
  );
}
