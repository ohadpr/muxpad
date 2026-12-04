import type { AppWithStatus } from '@muxpad/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostedState } from '../lib/hosted';

/**
 * HostedAppView MUST NOT FLASH "No app called …" OR "no process running"
 * WHILE THE INITIAL /api/apps FETCH IS STILL IN FLIGHT.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = vi.hoisted(() => ({
  slug: 'notes',
  hosted: {
    apps: [] as AppWithStatus[],
    artifacts: [],
    base: null,
    loading: true,
    error: null,
    refresh: async () => {},
  } as HostedState,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: Record<string, unknown>) => (
    <a {...rest}>{children as React.ReactNode}</a>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: mockState.slug }),
}));

vi.mock('../lib/hosted', async (original) => ({
  ...(await original<object>()),
  useHosted: () => mockState.hosted,
}));

vi.mock('../components/XtermPane', () => ({
  XtermPane: ({ paneId }: { paneId: string }) => <div data-testid={`xterm-${paneId}`} />,
}));

import { HostedAppView } from './HostedView';

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

beforeEach(() => {
  mockState.slug = 'notes';
  mockState.hosted = {
    apps: [],
    artifacts: [],
    base: null,
    loading: true,
    error: null,
    refresh: async () => {},
  };
  window.history.replaceState({}, '', '/hosted/a/notes');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
});

describe('HostedAppView loading state', () => {
  it('shows Loading… instead of flashing "No app called …" while initial fetch is in flight', async () => {
    await act(async () => {
      root!.render(<HostedAppView />);
    });
    expect(host!.textContent).toContain('Loading…');
    expect(host!.textContent).not.toContain('No app called');

    // Once loaded with the app present, renders the iframe.
    mockState.hosted = {
      ...mockState.hosted,
      loading: false,
      apps: [
        {
          id: 'a1',
          slug: 'notes',
          name: 'Notes',
          url: 'http://127.0.0.1:4322',
          enabled: true,
          state: 'running',
          pane_id: 'p1',
        } as AppWithStatus,
      ],
    };
    await act(async () => {
      root!.render(<HostedAppView />);
    });
    expect(host!.querySelector('iframe.hosted-app-frame')).not.toBeNull();
  });

  it('shows Loading… instead of flashing "no process running" when opened with ?logs=true', async () => {
    window.history.replaceState({}, '', '/hosted/a/notes?logs=true');
    await act(async () => {
      root!.render(<HostedAppView />);
    });
    expect(host!.textContent).toContain('Loading…');
    expect(host!.textContent).not.toContain('no process running');
  });

  it('still shows "No app called …" once loading finishes and the slug is absent', async () => {
    mockState.hosted = { ...mockState.hosted, loading: false, apps: [] };
    await act(async () => {
      root!.render(<HostedAppView />);
    });
    expect(host!.textContent).toContain('No app called “notes”');
  });
});
