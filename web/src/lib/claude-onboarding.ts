import { req } from '../api';

/**
 * Team onboarding, client half (server: team/claude-onboarding.ts).
 *
 * Everything here is about the SIGNED-IN PERSON's own account. The server
 * never answers /api/me/claude with anybody else's.
 */
/** The only prompt: a subscription you connected was signed out. */
export type PromptKind = 'signed_out';

export type AccountHealth =
  | { state: 'ok' }
  | { state: 'full'; until: number; reason: string }
  | { state: 'signed_out'; since: number; retrying: boolean }
  | { state: 'disabled' };

export interface QuotaUse {
  scope: string;
  utilization: number;
  status: string;
  resetsAt: number | null;
  updatedAt: number;
}

export interface OwnedAccount {
  id: string;
  label: string;
  health: AccountHealth;
  usage: QuotaUse[];
}

export interface MyClaude {
  enabled: boolean;
  onboarded?: boolean;
  /** Every subscription this person contributed: none, one or several. */
  accounts?: OwnedAccount[];
  needs?: PromptKind | null;
  prompt?: PromptKind | null;
  pending?: { id: string; url: string; accountId?: string; existing?: boolean } | null;
  /** Why connecting is impossible right now (the pool still shares one
   *  person's profile and an admin must move it). */
  blocked?: string | null;
}

export type ConversionPlan =
  | { needed: false }
  | {
      needed: true;
      source: string;
      steps: { id: string; label: string; action: 'relink' | 'disable' | 'keep'; why: string }[];
      consequences: string[];
      blocked: string | null;
    };

export type ConnectResult =
  | { ok: true; account: { id: string; label: string } }
  | { ok: false; error: string; retry: boolean };

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export const fetchMyClaude = () => req<MyClaude>('/api/me/claude');
export const markWelcomed = () => req('/api/me/claude/welcome', json({}));
export const dismissPrompt = () => req('/api/me/claude/dismiss', json({}));
/** `accountId`: reconnect that account of yours. Absent: add another. */
export const startConnect = (accountId?: string) =>
  req<{ id: string; url: string }>('/api/me/claude/connect', json(accountId ? { accountId } : {}));
export const submitCode = (id: string, code: string) =>
  req<ConnectResult>(`/api/me/claude/connect/${encodeURIComponent(id)}/code`, json({ code }));
export const cancelConnect = () => req('/api/me/claude/connect', { method: 'DELETE' });

/** "Claude subscription" in the identity menu opens the connect flow. */
export const OPEN_CLAUDE_CONNECT_EVENT = 'muxpad:open-claude-connect';
export function openClaudeConnect(accountId?: string): void {
  window.dispatchEvent(
    new CustomEvent(OPEN_CLAUDE_CONNECT_EVENT, { detail: accountId ? { accountId } : {} }),
  );
}

/** Window names, as a person reads them. */
export function windowName(scope: string): string {
  return (
    {
      five_hour: '5-hour',
      seven_day: 'weekly',
      seven_day_opus: 'weekly Opus',
      seven_day_sonnet: 'weekly Sonnet',
    }[scope] ?? scope.replace(/_/g, ' ')
  );
}
