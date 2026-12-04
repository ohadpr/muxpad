import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explainMsgvaultError } from './msgvault.mjs';

// A REFUSAL NOBODY CAN ACT ON IS A BUG REPORT WAITING TO HAPPEN.
//
// `your mail request failed: Error: draft_disabled` was the whole message, and
// it sent the owner and an agent looking in the wrong place twice — the owner
// knew drafting worked for him (it does: draft-reply) and read this as muxpad
// having broken. These assertions pin the sentence that stops that.

test('draft_disabled on a compose says it is the SOURCE, not a permission', () => {
  const out = explainMsgvaultError('msgvault.draft-compose', 'Error: draft_disabled');
  assert.match(out, /^draft_disabled/, 'keeps the archive’s own searchable word');
  assert.match(out, /GMAIL source/i);
  assert.match(out, /draft-reply/, 'names the verb that DOES work');
  assert.match(out, /\[\[imap\.drafts\]\]/, 'names what would change it');
  assert.match(out, /no permission change/i, 'closes off the wrong fix');
});

test('invalid_args on a compose names the mailbox that did not resolve', () => {
  const out = explainMsgvaultError('msgvault.draft-compose', 'Error: invalid_args');
  assert.match(out, /^invalid_args/);
  assert.match(out, /destination mailbox/i);
});

test('an agent-delegated refusal says the owner has to run it', () => {
  const out = explainMsgvaultError(
    'msgvault.run',
    'Error: list-accounts is not available in agent-delegated mode',
  );
  assert.match(out, /agent-delegated mode/);
  assert.match(out, /run by the owner/i);
});

test('the same codes on OTHER actions are passed through untouched', () => {
  // draft-reply really can fail with draft_disabled for an unrelated reason;
  // explaining it as a compose limitation would be a new wrong answer.
  const raw = 'Error: draft_disabled';
  assert.equal(explainMsgvaultError('msgvault.draft-reply', raw), raw);
  assert.equal(
    explainMsgvaultError('msgvault.search', 'Error: invalid_args'),
    'Error: invalid_args',
  );
});

test('anything it has no sentence for is returned verbatim', () => {
  assert.equal(
    explainMsgvaultError('msgvault.stats', 'could not reach the archive'),
    'could not reach the archive',
  );
  assert.equal(explainMsgvaultError('msgvault.stats', undefined), '');
});
