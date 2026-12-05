import { displayName, useMe } from '../lib/me';

/**
 * Settings → General: who you are signed in as (team-muxpad). Shows nothing
 * on an install with team sign-in off, where there is nobody to name.
 */
export function AccountSection() {
  const me = useMe();
  if (!me || me.mode !== 'proxy' || !me.user) return null;
  return (
    <div className="settings-account" aria-label="Account">
      <p>
        Signed in as <strong>{displayName(me.user)}</strong> ({me.user.email})
        {me.user.role === 'admin' ? ' · admin' : ''}
      </p>
      {me.signOutUrl && <a href={me.signOutUrl}>Sign out</a>}
    </div>
  );
}
