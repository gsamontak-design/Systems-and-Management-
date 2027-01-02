import { BOTTOM, LEFT, RIGHT } from './documentPdf.js';
import { drawPdf, PdfWriter, printable, wrapText } from './pdf.js';

/** One piece of a plain document: a heading, a paragraph, or a small gray note. */
export interface Words {
  kind?: 'heading' | 'text' | 'note';
  text: string;
}

/** A document of only words, as a PDF: a title, then headings and paragraphs. */
export function wordsPdf(title: string, parts: readonly Words[]): Buffer {
  return drawPdf(() => {
    const pdf = new PdfWriter();
    pdf.addPage();
    let y = 64;
    const write = (text: string, size: number, bold = false, gray = 0) => {
      for (const line of text.split('\n')) {
        for (const l of wrapText(printable(line, title), RIGHT - LEFT, size, bold)) {
          if (y > BOTTOM) {
            pdf.addPage();
            y = 64;
          }
          pdf.text(l, LEFT, y, { size, bold, gray });
          y += size + 4.5;
        }
      }
    };
    write(title, 17, true);
    y += 8;
    for (const { kind = 'text', text } of parts) {
      if (kind === 'heading') {
        y += 8;
        write(text, 12, true);
        y += 2;
      } else {
        write(text, kind === 'note' ? 8.5 : 10.5, false, kind === 'note' ? 0.4 : 0);
        y += 6;
      }
    }
    return pdf.finish(title);
  });
}
