import { useCallback, useEffect, useState } from 'react';
import './SecretsSettings.css';

/**
 * ── SETTINGS → SECRETS ──────────────────────────────────────────────────
 *
 * The management half: see what is saved, add one by hand, replace a value,
 * delete. The chat's own box (SecretRequestCard) is the path an AGENT takes;
 * this is the path a person takes when nothing asked them.
 *
 * NO VALUE IS EVER FETCHED HERE, and the server would refuse anyway — reading
 * one needs a pane key, which a browser does not have. So this screen knows a
 * name, a note and a LENGTH, and that is all it can show no matter what it is
 * asked to do. A list of keys is a thing people screen-share.
 *
 * Replacing a value is therefore write-only: the field starts empty and says
 * so, rather than pre-filling something it could not have.
 */
interface Row {
  name: string;
  note?: string;
  created_at: number;
  updated_at: number;
  length: number;
}

const NAME_OK = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function SecretsSettings({ active }: { active: boolean }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/secrets', { cache: 'no-store' });
      if (!r.ok) throw new Error('no');
      const body = (await r.json()) as { secrets?: Row[] };
      setRows(body.secrets ?? []);
      setError('');
    } catch {
      setRows([]);
      setError('could not read the list');
    }
  }, []);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  const reset = () => {
    setEditing(null);
    setAdding(false);
    setName('');
    setValue('');
    setNote('');
  };

  const save = async (target: string) => {
    setBusy(true);
    try {
      const r = await fetch(`/api/secrets/${encodeURIComponent(target)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value, ...(note.trim() ? { note: note.trim() } : {}) }),
      });
      if (!r.ok) {
        const e = (await r.json().catch(() => null)) as { error?: { message?: string } } | null;
        setError(e?.error?.message ?? 'that did not save');
        return;
      }
      reset();
      await load();
    } finally {
      setBusy(false);
    }
  };

  const remove = async (target: string) => {
    setBusy(true);
    try {
      await fetch(`/api/secrets/${encodeURIComponent(target)}`, { method: 'DELETE' });
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section hidden={!active} aria-label="Secrets" className="secrets-settings">
      <p className="secrets-settings__lede">
        Somewhere for an API key to live that is not a chat log. A chat can ask for one with{' '}
        <code>muxpad secret ask NAME</code>, which opens a box above its composer; any agent on this
        machine can then read it with <code>muxpad secret get NAME</code>.
      </p>
      {/* SAID PLAINLY, because the alternative is someone assuming otherwise.
          The file is 0600 next to the database; this is about keeping keys out
          of transcripts, not about surviving someone with your disk. */}
      <p className="secrets-settings__caveat">
        Not a vault: stored unencrypted on this machine, readable by anything running as you.
      </p>

      {error ? <p className="secrets-settings__error">{error}</p> : null}

      <ul className="secrets-settings__list">
        {(rows ?? []).map((row) => (
          <li key={row.name} className="secrets-settings__row">
            <div className="secrets-settings__meta">
              <code className="secrets-settings__name">{row.name}</code>
              <span className="secrets-settings__len">{row.length} chars</span>
              {row.note ? <span className="secrets-settings__note">{row.note}</span> : null}
            </div>
            {editing === row.name ? (
              <form
                className="secrets-settings__form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (value) void save(row.name);
                }}
              >
                <input
                  className="secrets-settings__input"
                  type="password"
                  autoComplete="off"
                  placeholder="new value — the old one is never shown"
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  // biome-ignore lint/a11y/noAutofocus: the row expanded because the user asked to edit it
                  autoFocus
                />
                <input
                  className="secrets-settings__input"
                  type="text"
                  placeholder={row.note ?? 'note (optional)'}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
                <button type="submit" disabled={busy || !value}>
                  Replace
                </button>
                <button type="button" onClick={reset} disabled={busy}>
                  Cancel
                </button>
              </form>
            ) : (
              <div className="secrets-settings__actions">
                <button
                  type="button"
                  onClick={() => {
                    reset();
                    setEditing(row.name);
                  }}
                >
                  Replace
                </button>
                <button type="button" onClick={() => void remove(row.name)} disabled={busy}>
                  Delete
                </button>
              </div>
            )}
          </li>
        ))}
        {rows && rows.length === 0 ? (
          <li className="secrets-settings__empty">Nothing saved yet.</li>
        ) : null}
      </ul>

      {adding ? (
        <form
          className="secrets-settings__form secrets-settings__form--new"
          onSubmit={(e) => {
            e.preventDefault();
            if (NAME_OK.test(name) && value) void save(name);
          }}
        >
          <input
            className="secrets-settings__input"
            type="text"
            placeholder="NAME"
            value={name}
            onChange={(e) => setName(e.target.value)}
            // biome-ignore lint/a11y/noAutofocus: the form opened because the user asked for it
            autoFocus
          />
          <input
            className="secrets-settings__input"
            type="password"
            autoComplete="off"
            placeholder="value"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <input
            className="secrets-settings__input"
            type="text"
            placeholder="note (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <button type="submit" disabled={busy || !NAME_OK.test(name) || !value}>
            Save
          </button>
          <button type="button" onClick={reset} disabled={busy}>
            Cancel
          </button>
          {name && !NAME_OK.test(name) ? (
            <p className="secrets-settings__error">
              Letters, digits and underscores, starting with a letter — it becomes an environment
              variable name.
            </p>
          ) : null}
        </form>
      ) : (
        <button
          type="button"
          className="secrets-settings__add"
          onClick={() => {
            reset();
            setAdding(true);
          }}
        >
          Add a secret
        </button>
      )}
    </section>
  );
}
