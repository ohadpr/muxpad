import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SecretStore, validName } from './SecretStore.js';

const dir = () => mkdtempSync(join(tmpdir(), 'muxpad-secrets-'));

describe('SecretStore', () => {
  it('round-trips a value, and lists it without ever saying what it is', () => {
    const s = new SecretStore(dir());
    s.set('OPENAI_KEY', 'sk-abcdefghijklmnop', { note: 'the research account' });
    expect(s.get('OPENAI_KEY')).toBe('sk-abcdefghijklmnop');

    const [row] = s.list();
    expect(row).toMatchObject({ name: 'OPENAI_KEY', note: 'the research account', length: 19 });
    // THE WHOLE POINT. A list is what Settings renders and what the CLI
    // prints; a value in either of those is a value in a screenshot.
    expect(JSON.stringify(s.list())).not.toContain('sk-abc');
  });

  it('writes 0600 and nothing looser', () => {
    const d = dir();
    const s = new SecretStore(d);
    s.set('A_KEY', 'value-on-disk');
    expect(statSync(join(d, 'secrets.json')).mode & 0o777).toBe(0o600);
  });

  it('survives a crash mid-write: the file is renamed into place, never patched', () => {
    const d = dir();
    const s = new SecretStore(d);
    s.set('FIRST', 'one-value-here');
    s.set('SECOND', 'another-value');
    const raw = readFileSync(join(d, 'secrets.json'), 'utf8');
    expect(() => JSON.parse(raw)).not.toThrow();
    expect(new SecretStore(d).list().map((r) => r.name)).toEqual(['FIRST', 'SECOND']);
  });

  it('REFUSES to overwrite a file it cannot read', () => {
    // Otherwise the first write after a corruption silently deletes every
    // secret the owner had — the read falls back to {} and the write makes
    // that the truth.
    const d = dir();
    writeFileSync(join(d, 'secrets.json'), 'this is not json', { mode: 0o600 });
    const s = new SecretStore(d);
    expect(s.list()).toEqual([]);
    expect(() => s.set('X_KEY', 'anything')).toThrow(/unreadable/);
    expect(readFileSync(join(d, 'secrets.json'), 'utf8')).toBe('this is not json');
  });

  it('updates in place, keeping created_at and the note', () => {
    const s = new SecretStore(dir());
    s.set('K_ONE', 'first-value', { note: 'why it exists', now: 1000 });
    s.set('K_ONE', 'second-value', { now: 2000 });
    const [row] = s.list();
    expect(row).toMatchObject({ created_at: 1000, updated_at: 2000, note: 'why it exists' });
    expect(s.get('K_ONE')).toBe('second-value');
  });

  it('removes, and says whether there was anything to remove', () => {
    const s = new SecretStore(dir());
    s.set('GONE_SOON', 'value-here');
    expect(s.remove('GONE_SOON')).toBe(true);
    expect(s.remove('GONE_SOON')).toBe(false);
    expect(s.get('GONE_SOON')).toBeNull();
  });

  it('a name is a shell-safe identifier, because that is where it ends up', () => {
    for (const ok of ['A', 'OPENAI_KEY', 'k9_x']) expect(validName(ok), ok).toBe(true);
    for (const bad of [
      '',
      '9LEADING',
      'has-dash',
      'has space',
      'has/slash',
      '../escape',
      'a'.repeat(65),
    ])
      expect(validName(bad), bad).toBe(false);
    expect(() => new SecretStore(dir()).set('has space', 'v')).toThrow();
  });

  it('values() is longest-first, and skips what is too short to redact', () => {
    // Redacting "abc" before "abc123" leaves "•••123" on screen, which shows
    // the reader exactly how much of the real value survived.
    const s = new SecretStore(dir());
    s.set('SHORT_ONE', 'tiny');
    s.set('LONG_ONE', 'a-long-enough-secret');
    s.set('MID_ONE', 'medium-x');
    expect(s.values().map((v) => v.name)).toEqual(['LONG_ONE', 'MID_ONE']);
  });

  it('a corrupt entry is skipped, not fatal — the rest of the file still works', () => {
    const d = dir();
    writeFileSync(
      join(d, 'secrets.json'),
      JSON.stringify({ GOOD_ONE: { value: 'kept-value' }, 'bad name': { value: 'x' }, ODD: 7 }),
      { mode: 0o600 },
    );
    chmodSync(join(d, 'secrets.json'), 0o600);
    const s = new SecretStore(d);
    expect(s.list().map((r) => r.name)).toEqual(['GOOD_ONE']);
    expect(s.get('GOOD_ONE')).toBe('kept-value');
  });
});
