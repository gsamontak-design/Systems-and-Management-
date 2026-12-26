import { describe, expect, it } from 'vitest';
import { emptyCard, parseDesign, parseEmail, writeEmail } from '../src/emailBlocks.js';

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

  it('keeps who sees a block', () => {
    const body = '%? on=L1\n% align=center\nFor VIPs\n\n%? not=L1\n---\n\nFor all';
    const blocks = parseEmail(body);
    expect(blocks).toEqual([
      { type: 'text', text: 'For VIPs', look: { align: 'center' }, when: { list: 'L1', on: true } },
      { type: 'divider', when: { list: 'L1', on: false } },
      { type: 'text', text: 'For all' },
    ]);
    expect(writeEmail(blocks)).toBe(body);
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

  it('keeps a picture that is a link, and drops an address that is none', () => {
    const body = '[![Tulips](sam:abcdef)](https://shop.example/a)';
    const block = { type: 'image', alt: 'Tulips', src: 'sam:abcdef' } as const;
    expect(parseEmail(body)).toEqual([{ ...block, url: 'https://shop.example/a' }]);
    expect(writeEmail(parseEmail(body))).toBe(body);
    expect(writeEmail([{ ...block, url: 'https://' }])).toBe('![Tulips](sam:abcdef)');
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
  it('reads and writes the designer blocks: space, social, video, countdown, product, columns', () => {
    const body = [
      ':: space 40',
      ':: social\n[Instagram](https://ig.example/b)\n[Facebook](https://fb.example/b)',
      ':: video [Watch](https://youtu.be/abcdefghijk)',
      ':: countdown 2026-12-31 until the sale ends',
      '% bg=#f5f5f7\n:: product\n![Tulip](sam:pic_abcdefgh)\n### Tulips\n**£20**\nFresh\ntoday\n>> [Buy](https://s.example)',
      ':: columns\n### One\nfirst\n||\n![Two](https://img.example/2.png)',
    ].join('\n\n');
    const blocks = parseEmail(body);
    expect(blocks.map((b) => b.type)).toEqual([
      'spacer',
      'social',
      'video',
      'countdown',
      'product',
      'columns',
    ]);
    expect(blocks[4]).toEqual({
      type: 'product',
      look: { bg: '#f5f5f7' },
      card: {
        src: 'sam:pic_abcdefgh',
        alt: 'Tulip',
        title: 'Tulips',
        price: '£20',
        text: 'Fresh\ntoday',
        label: 'Buy',
        url: 'https://s.example',
      },
    });
    expect(writeEmail(blocks)).toBe(body);
    const empty = writeEmail([
      { type: 'columns', cards: [emptyCard(), emptyCard(), { ...emptyCard(), title: 'Roses' }] },
    ]);
    expect(empty).toBe(':: columns\n||\n||\n### Roses');
    expect(parseEmail(empty)).toHaveLength(1);
    // Half-filled blocks write nothing, and words can't turn into other lines.
    expect(
      writeEmail([
        { type: 'social', links: [{ label: 'X', url: 'https://' }] },
        { type: 'video', label: 'Watch', url: 'nope' },
        { type: 'countdown', date: '', words: '' },
        { type: 'product', card: { ...emptyCard(), text: '### not a title' } },
        { type: 'spacer', size: 500 },
      ]),
    ).toBe(':: product\n\u200b### not a title\n\n:: space 120');
    expect(parseEmail(':: product\n\u200b### not a title')[0]).toMatchObject({
      card: { title: '', text: '\u200b### not a title' },
    });
  });
});
