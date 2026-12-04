import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const req = vi.fn();
vi.mock('../../api', () => ({
  ApiError: class ApiError extends Error {},
  req: (...args: unknown[]) => req(...args),
}));

describe('fetchReviewStatus caching', () => {
  beforeEach(() => {
    vi.resetModules();
    req.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('coalesces concurrent calls and reuses a resolved server capability across tab switches', async () => {
    req.mockResolvedValue({ configured: true });
    const { fetchReviewStatus } = await import('./client');
    const [a, b] = await Promise.all([fetchReviewStatus(), fetchReviewStatus()]);
    const c = await fetchReviewStatus();
    expect(a).toEqual({ configured: true });
    expect(b).toEqual({ configured: true });
    expect(c).toEqual({ configured: true });
    expect(req).toHaveBeenCalledTimes(1);
  });

  it('does not permanently cache a network failure', async () => {
    req.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ configured: false });
    const { fetchReviewStatus } = await import('./client');
    expect(await fetchReviewStatus()).toBeNull();
    expect(await fetchReviewStatus()).toEqual({ configured: false });
    expect(req).toHaveBeenCalledTimes(2);
  });
});
