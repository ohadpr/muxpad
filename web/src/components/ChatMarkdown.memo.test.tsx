import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const seenPlugins = vi.hoisted(() => [] as unknown[]);
const renderCalls = vi.hoisted(() => vi.fn());

vi.mock('react-markdown', () => ({
  default: (props: { remarkPlugins?: unknown; children?: string }) => {
    renderCalls(props.children);
    seenPlugins.push(props.remarkPlugins);
    return <div data-testid="rm">{props.children}</div>;
  },
}));

import { Markdown } from './ChatMarkdown';

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  seenPlugins.length = 0;
  renderCalls.mockClear();
});

describe('Markdown memoization and stable remarkPlugins', () => {
  it('skips re-rendering when text and hl are unchanged, and reuses the same remarkPlugins array across renders', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(<Markdown text="hello **world**" />);
    });
    expect(renderCalls).toHaveBeenCalledTimes(1);

    // Re-rendering parent with identical props must skip Markdown completely.
    await act(async () => {
      root!.render(<Markdown text="hello **world**" />);
    });
    expect(renderCalls).toHaveBeenCalledTimes(1);

    // Streaming update re-renders with the SAME remarkPlugins array reference.
    await act(async () => {
      root!.render(<Markdown text="hello **world**!" />);
    });
    expect(renderCalls).toHaveBeenCalledTimes(2);
    expect(seenPlugins[0]).toBe(seenPlugins[1]);
  });
});
