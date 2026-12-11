import { useSignedOut } from '../lib/signed-out';
import './SignedOut.css';

/**
 * Shown over everything when the server answered "nobody" (lib/signed-out).
 * Says who the server thinks you are, what was missing, and what to do —
 * instead of a cockpit that loads forever.
 */
export function SignedOut() {
  const r = useSignedOut();
  if (!r) return null;
  return (
    <div className="signed-out" role="alert" aria-live="assertive">
      <div className="signed-out-card">
        <h1>You are not signed in to this muxpad</h1>
        <p>
          <strong>Who the server thinks you are:</strong> {r.claimed ? r.claimed : 'nobody'}
        </p>
        <p>
          <strong>Why:</strong> {r.message}.
        </p>
        {r.hint && (
          <p>
            <strong>What to do:</strong> {r.hint}.
          </p>
        )}
        {r.mode && <p className="signed-out-mode">sign-in mode: {r.mode}</p>}
        <button type="button" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    </div>
  );
}
