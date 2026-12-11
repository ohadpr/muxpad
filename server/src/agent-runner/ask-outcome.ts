/**
 * What became of an `ask_user` question, and the words the MODEL gets for it.
 *
 * Three outcomes, and the point of the type is that they stay three:
 *
 *   answered  — the user picked or typed something.
 *   dismissed — the user CLOSED the card. A deliberate act: they saw the
 *               question and declined to choose. Not consent to any option.
 *   withdrawn — nobody decided anything: the turn was stopped, or the runner
 *               shut down, and the question went with it.
 *
 * Dismissed used to be indistinguishable from withdrawn — both resolved
 * `null` and both told the model "the user dismissed the question", which was
 * false for a Stop and left an agent no way to tell "they said no" from "they
 * said nothing". The first line of every result is a fixed tag so the outcome
 * is machine-readable, not just phrased.
 */

export type AskAnswers = Array<{ question: string; answers: string[] }>;

export type AskOutcome =
  | { kind: 'answered'; answers: AskAnswers }
  | { kind: 'dismissed' }
  | { kind: 'withdrawn'; reason: 'interrupted' | 'shutdown' };

export const ASK_DISMISSED_TAG = '[ask_user: dismissed]';
export const ASK_WITHDRAWN_TAG = '[ask_user: withdrawn]';

export function askUserResultText(outcome: AskOutcome): string {
  if (outcome.kind === 'answered') {
    return outcome.answers
      .map((a) => `${a.question}\n→ ${a.answers.join(', ') || '(no selection)'}`)
      .join('\n\n');
  }
  if (outcome.kind === 'dismissed') {
    return [
      ASK_DISMISSED_TAG,
      'The user closed this question without answering. They chose no option and typed nothing, so do NOT treat this as agreement to any option.',
      'Decide for yourself: if a safe, reversible default exists, proceed on it and say which one you took; if the decision really is theirs and nothing safe can go ahead without it, stop and say plainly what you still need.',
    ].join('\n');
  }
  return [
    ASK_WITHDRAWN_TAG,
    `The question was cancelled before anyone answered it (${outcome.reason === 'interrupted' ? 'the turn was stopped' : 'the agent is shutting down'}). The user did not respond to it either way.`,
  ].join('\n');
}
