import { req } from '../api';

/**
 * Team onboarding, client half (server: team/claude-onboarding.ts).
 *
 * Everything here is about the SIGNED-IN PERSON's own account. The server
 * never answers /api/me/claude with anybody else's.
 */
export type PromptKind = 'never_connected' | 'signed_out';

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

export interface MyClaude {
  enabled: boolean;
  onboarded?: boolean;
  account?: { id: string; label: string; health: AccountHealth; usage: QuotaUse[] } | null;
  needs?: PromptKind | null;
  prompt?: PromptKind | null;
  pending?: { id: string; url: string } | null;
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
export const startConnect = () =>
  req<{ id: string; url: string }>('/api/me/claude/connect', json({}));
export const submitCode = (id: string, code: string) =>
  req<ConnectResult>(`/api/me/claude/connect/${encodeURIComponent(id)}/code`, json({ code }));
export const cancelConnect = () => req('/api/me/claude/connect', { method: 'DELETE' });

/** "Claude subscription" in the identity menu opens the connect flow. */
export const OPEN_CLAUDE_CONNECT_EVENT = 'muxpad:open-claude-connect';
export function openClaudeConnect(): void {
  window.dispatchEvent(new CustomEvent(OPEN_CLAUDE_CONNECT_EVENT));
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
