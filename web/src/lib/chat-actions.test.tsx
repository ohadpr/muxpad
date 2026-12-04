import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useChatActions } from './chat-actions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function Probe({ paneId, pollMs, active }: { paneId: string; pollMs: number; active: boolean }) {
  const actions = (useChatActions as (id: string, ms?: number, active?: boolean) => unknown[])(
    paneId,
    pollMs,
    active,
  );
  return <div data-count={actions.length} />;
}

describe('useChatActions visibility and active-pane gating', () => {
  it('does not poll in the background for a hidden visited tab (active=false)', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ actions: [] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(<Probe paneId="p-1" pollMs={8000} active={true} />);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Switch away to another tab: this pane stays mounted with active=false.
    await act(async () => {
      root?.render(<Probe paneId="p-1" pollMs={8000} active={false} />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Switch back: refreshes immediately.
    await act(async () => {
      root?.render(<Probe paneId="p-1" pollMs={8000} active={true} />);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('pauses polling while the document is hidden and resumes when visible', async () => {
    vi.useFakeTimers();
    let vis: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => vis);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ actions: [] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root?.render(<Probe paneId="p-2" pollMs={8000} active={true} />);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vis = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(32_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vis = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
