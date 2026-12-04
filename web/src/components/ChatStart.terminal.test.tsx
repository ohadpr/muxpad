import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { OpenInsteadStrip } from './ChatStart';

/** Review R3 (L1): no "Terminal" offer when the caller passes none (a team member). */
describe('OpenInsteadStrip terminal offer', () => {
  const base = { busy: null, error: null, onBackend: () => {}, onWeb: () => {} };
  it('is shown with a handler and hidden without one', () => {
    expect(renderToStaticMarkup(<OpenInsteadStrip {...base} onTerminal={() => {}} />)).toContain(
      'Terminal</span>',
    );
    expect(renderToStaticMarkup(<OpenInsteadStrip {...base} />)).not.toContain('Terminal</span>');
  });
});
