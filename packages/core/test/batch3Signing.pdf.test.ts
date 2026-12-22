import { mkdirSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createCompany, createQuote, quotePdf, saveSettings, statementPdf } from '../src/index.js';
import { drawPdf, isRtl, PdfWriter, printable, wrapText } from '../src/revenue/pdf.js';
import { readPdf, withoutMac } from './batch3Signing.helpers.js';
import { makeCtx } from './helpers.js';

const mac = it.skipIf(process.platform !== 'darwin');
/** Set SAM_PDFS to a folder to look at the files. */
const keep = (name: string, bytes: Buffer) => {
  const dir = process.env.SAM_PDFS;
  if (dir === undefined) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${name}.pdf`, bytes);
};

const SCRIPTS: Record<string, { title: string; line: string; notes: string }> = {
  greek: {
    title: 'Προσφορά για τον κήπο',
    line: 'Σχεδιασμός κήπου',
    notes: 'Ευχαριστούμε για την εμπιστοσύνη σας.',
  },
  cyrillic: {
    title: 'Коммерческое предложение',
    line: 'Проектирование сада',
    notes: 'Срок действия: тридцать дней.',
  },
  arabic: {
    title: 'عرض سعر لتصميم الحديقة',
    line: 'تصميم الحديقة وزراعة الأشجار',
    notes:
      'شكرا لثقتكم بنا. Bloom ترحب بكم، ويسري هذا العرض لمدة ثلاثين يوما من تاريخ الإرسال ويشمل جميع المواد والعمل في الموقع والتنظيف بعد الانتهاء.',
  },
  hebrew: { title: 'הצעת מחיר לגינה', line: 'תכנון גינה', notes: 'תודה על האמון שלכם.' },
  bengali: {
    title: 'বাগানের মূল্যপ্রস্তাব',
    line: 'কৃষ্ণচূড়া গাছ রোপণ ও পরিচর্যা',
    notes:
      'আপনার আস্থার জন্য ধন্যবাদ। এই প্রস্তাব ত্রিশ দিন পর্যন্ত কার্যকর থাকবে এবং এতে সমস্ত উপকরণ ও শ্রম অন্তর্ভুক্ত রয়েছে।',
  },
  hindi: {
    title: 'बगीचे का मूल्य प्रस्ताव',
    line: 'वृक्षारोपण और देखभाल',
    notes: 'आपके विश्वास के लिए धन्यवाद।',
  },
  tamil: { title: 'தோட்ட விலைப்புள்ளி', line: 'மரம் நடுதல்', notes: 'உங்கள் நம்பிக்கைக்கு நன்றி.' },
  chinese: {
    title: '花园设计报价单',
    line: '花园设计与植树',
    notes: '感谢您的信任。本报价三十天内有效。',
  },
  japanese: {
    title: 'お見積書',
    line: '庭園の設計',
    notes: 'ご信頼いただきありがとうございます。',
  },
  korean: { title: '정원 견적서', line: '정원 설계', notes: '믿어 주셔서 감사합니다.' },
};

function quoteIn(s: { title: string; line: string; notes: string }, plain = false) {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: plain ? 'Bloom' : `Bloom ${s.title}`,
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
    defaultCurrency: 'INR',
  });
  const company = createCompany(ctx, { name: s.line });
  const q = createQuote(ctx, {
    title: s.title,
    companyId: company.id,
    notes: s.notes,
    lines: [
      { name: s.line, description: s.notes, quantity: 2, unitPrice: 1250.5, taxPercent: 18 },
      { name: 'Delivery', quantity: 1, unitPrice: 100 },
    ],
  });
  return { ctx, q, company };
}

describe('PDFs in every language', () => {
  mac.each(Object.entries(SCRIPTS))('draws a quote in %s', (name, s) => {
    const { ctx, q } = quoteIn(s);
    const file = quotePdf(ctx, q.id);
    keep(name, file.bytes);
    const seen = readPdf(file.bytes);
    expect(seen.pages).toBe(1);
    // The numbers are the same as in any other quote, and can be selected and copied.
    for (const x of ['₹2,501.00', '₹2,601.00', '₹450.18', '₹3,051.18', 'Delivery', 'Valid until']) {
      expect(seen.text).toContain(x);
    }
    // Letters that don't change shape come back as they were typed.
    if (['greek', 'cyrillic', 'chinese', 'japanese', 'korean'].includes(name)) {
      expect(seen.text).toContain(s.title);
    }
  });

  mac('puts a statement and long text on the page, line by line', () => {
    const bengali = SCRIPTS.bengali ?? { title: '', line: '', notes: '' };
    const { ctx, company } = quoteIn(bengali);
    expect(readPdf(statementPdf(ctx, { companyId: company.id }).bytes).text).toContain('Statement');
    const lines = drawPdf(() => wrapText(printable(bengali.notes, 'x'), 120, 9));
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.join(' ')).toBe(bengali.notes);
    // A line of an Arabic text that starts with a Latin word still reads from the right.
    const arabic = drawPdf(() => wrapText('مرحبا بكم Bloom Garden Centre', 45, 9));
    expect(arabic.length).toBeGreaterThan(1);
    expect(arabic.every(isRtl)).toBe(true);
    expect(drawPdf(() => wrapText('Garden مرحبا بكم جميعا', 40, 9)).some(isRtl)).toBe(false);
  });

  mac('names letters no font on the computer has', () => {
    expect(() => drawPdf(() => wrapText(printable('\u{e123}', 'x'), 100, 9))).toThrow(
      /no letters for/,
    );
  });

  it('makes the very same file as before for European letters', () => {
    const { ctx, q } = quoteIn({ title: 'Zażółć', line: 'Größe', notes: 'Señor' }, true);
    const file = quotePdf(ctx, q.id).bytes;
    expect(file.toString('latin1')).toContain('/Producer (SAM)');
    withoutMac(() => {
      expect(quotePdf(ctx, q.id).bytes.equals(file)).toBe(true);
    });
  });

  it('says what it cannot draw without macOS', () => {
    const { ctx, q } = quoteIn(SCRIPTS.greek ?? { title: '', line: '', notes: '' });
    withoutMac(() => {
      expect(() => quotePdf(ctx, q.id)).toThrow(/can't show "[Α-ω]/);
    });
  });

  it('draws a path, such as a signature', () => {
    const pdf = new PdfWriter();
    pdf.addPage();
    pdf.path([]);
    pdf.path([
      [10, 10],
      [20, 30],
    ]);
    expect(pdf.finish('x').length).toBeGreaterThan(100);
  });
});
