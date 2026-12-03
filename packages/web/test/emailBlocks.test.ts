import { describe, expect, it } from 'vitest';
import { parseEmail, writeEmail } from '../src/emailBlocks.js';

describe('email designer blocks', () => {
  it('reads every kind of block and writes it back the same', () => {
    const body = [
      '## Spring is here',
      'Hi {{firstName | there}},\nTulips are in.',
      '- Roses\n- Lilies',
      '>> [Book now](https://bloom.example/book)',
      '---',
      '### Small heading',
    ].join('\n\n');
    const blocks = parseEmail(body);
    expect(blocks.map((b) => b.type)).toEqual([
      'heading',
      'text',
      'list',
      'button',
      'divider',
      'heading',
    ]);
    expect(blocks[3]).toEqual({
      type: 'button',
      label: 'Book now',
      url: 'https://bloom.example/book',
    });
    expect(writeEmail(blocks)).toBe(body.replace('### Small', '## Small'));
  });

  it('drops empty blocks and tidies lists', () => {
    expect(
      writeEmail([
        { type: 'heading', text: '  ' },
        { type: 'text', text: ' Hello ' },
        { type: 'list', items: ' a \n\n b' },
        { type: 'button', label: 'Go', url: '' },
        { type: 'button', label: '', url: 'https://x.example' },
      ]),
    ).toBe('Hello\n\n- a\n- b');
    expect(parseEmail('\r\n\r\n')).toEqual([]);
    expect(parseEmail('>> [x](javascript:y)')).toEqual([
      { type: 'text', text: '>> [x](javascript:y)' },
    ]);
  });
});
