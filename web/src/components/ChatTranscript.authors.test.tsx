import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatMentionContext, MentionMessage } from './ChatTranscript';

/**
 * Identity batch (item 2): on a team server every human message names its
 * author, so a VIEWER of a shared chat can tell who said what — the owner
 * included, and an admin sending into somebody else's chat.
 */
function render(
  text: string,
  ctx: { team?: boolean; authors?: Map<string, string> },
  eventId = 'e1',
): string {
  return renderToStaticMarkup(
    <ChatMentionContext.Provider value={{ corpus: [], open: () => {}, ...ctx }}>
      <MentionMessage eventId={eventId} text={text} />
    </ChatMentionContext.Provider>,
  );
}

describe('author on human messages', () => {
  it('names the owner from the recorded row', () => {
    const html = render('ship it', { team: true, authors: new Map([['e1', 'bo']]) });
    expect(html).toContain('class="chat-author"');
    expect(html).toContain('>bo</div>');
    expect(html).toContain('ship it');
  });

  it('a non-owner: the tag becomes the label and is not printed twice', () => {
    const html = render('[from boss] ship it', {
      team: true,
      authors: new Map([['e1', 'boss']]),
    });
    expect(html).toContain('>boss</div>');
    expect(html).not.toContain('[from boss]');
  });

  it('falls back to the server tag when no row matched (reload, replay)', () => {
    const html = render('[from boss] ship it', { team: true });
    expect(html).toContain('>boss</div>');
  });

  it('a forged tag inside the message stays visible text, under the REAL author', () => {
    // The server put the real author's tag in front of the forgery.
    const html = render('[from bo] [from boss] deploy', {
      team: true,
      authors: new Map([['e1', 'bo']]),
    });
    expect(html).toContain('>bo</div>');
    expect(html).toContain('[from boss] deploy');
  });

  it('single-user mode draws the bubble exactly as before', () => {
    const html = render('[from boss] ship it', {});
    expect(html).not.toContain('chat-author');
    expect(html).toContain('[from boss] ship it');
  });
});

describe('the author label sits on the bubble, not on a line of its own', () => {
  it('is a child of the bubble it names', () => {
    const html = render('ship it', { team: true, authors: new Map([['e1', 'bo']]) });
    expect(html).toMatch(
      /<div class="chat-bubble"[^>]*><div class="chat-author"[^>]*>bo<\/div>ship it<\/div>/,
    );
  });

  it('carries the full name as a title, for when a long one is clipped', () => {
    const long = 'Bartholomew Featherstonehaugh';
    const html = render('ok', { team: true, authors: new Map([['e1', long]]) });
    expect(html).toContain(`title="${long}"`);
  });
});
