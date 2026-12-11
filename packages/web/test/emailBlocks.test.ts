import { describe, expect, it } from 'vitest';
import { parseDesign, parseEmail, writeEmail } from '../src/emailBlocks.js';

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

  it('keeps pictures, block colours and the page design', () => {
    const body = [
      '%% bg=#f5f5f7 accent=#0a84ff font=serif',
      '% align=center color=#ff375f\n## Sale',
      '![Tulips](https://img.example/t.png)',
      '% bg=#ff9f0a\n>> [Shop](https://s.example)',
    ].join('\n\n');
    const blocks = parseEmail(body);
    expect(blocks[0]).toEqual({
      type: 'heading',
      text: 'Sale',
      look: { align: 'center', color: '#ff375f' },
    });
    expect(blocks[1]).toEqual({ type: 'image', alt: 'Tulips', src: 'https://img.example/t.png' });
    expect(parseDesign(body)).toEqual({ bg: '#f5f5f7', accent: '#0a84ff', font: 'serif' });
    expect(writeEmail(blocks, parseDesign(body))).toBe(body);
    // Bad colours and picture links are never written.
    expect(
      writeEmail([
        { type: 'text', text: 'Hi', look: { color: 'red;x' } },
        { type: 'image', src: 'javascript:x', alt: '' },
      ]),
    ).toBe('Hi');
  });
});
