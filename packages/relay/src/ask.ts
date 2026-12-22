/** The page with a business's own survey. The app checks every answer again (core's ownSurveys.ts). */
export interface SurveyData {
  id: string;
  name: string;
  intro: string | null;
  thankYou: string;
  questions: {
    id: string;
    type: 'stars' | 'score' | 'yesno' | 'choice' | 'choices' | 'text';
    label: string;
    options: string[];
    required: boolean;
  }[];
}

const TYPES = ['stars', 'score', 'yesno', 'choice', 'choices', 'text'];
export const MAX_SURVEYS_BYTES = 1024 * 1024;

const text = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim() !== '' && v.length <= max;

/** What the app sent, only the parts that belong; null when it isn't a list of surveys. */
export function readSurveys(body: unknown): SurveyData[] | null {
  const list = (body as { surveys?: unknown } | null)?.surveys;
  if (!Array.isArray(list) || list.length > 200) return null;
  const out: SurveyData[] = [];
  for (const raw of list as unknown[]) {
    const s = (raw ?? {}) as Record<string, unknown>;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(s.id)) || !text(s.name, 200)) return null;
    if (!text(s.thankYou, 500) || (s.intro !== null && !text(s.intro, 1000))) return null;
    if (!Array.isArray(s.questions) || s.questions.length < 1 || s.questions.length > 20)
      return null;
    const questions: SurveyData['questions'] = [];
    for (const rawQ of s.questions as unknown[]) {
      const q = (rawQ ?? {}) as Record<string, unknown>;
      const options = q.options;
      if (
        !/^q\d{1,4}$/.test(String(q.id)) ||
        !TYPES.includes(String(q.type)) ||
        !text(q.label, 300) ||
        !Array.isArray(options) ||
        options.length > 20 ||
        !options.every((o) => text(o, 100))
      ) {
        return null;
      }
      questions.push({
        id: String(q.id),
        type: q.type as SurveyData['questions'][number]['type'],
        label: q.label,
        options: options,
        required: q.required === true,
      });
    }
    out.push({
      id: String(s.id),
      name: s.name,
      intro: s.intro,
      thankYou: s.thankYou,
      questions,
    });
  }
  return out;
}

const RANGE: Record<string, [string, string][]> = {
  stars: ['1', '2', '3', '4', '5'].map((n) => [n, n]),
  score: Array.from({ length: 11 }, (_, n) => [String(n), String(n)]),
  yesno: [
    ['yes', 'Yes'],
    ['no', 'No'],
  ],
};
const ENDS: Record<string, string> = {
  stars: '1 = very bad, 5 = very good',
  score: '0 = not at all, 10 = very much',
};

/** The questions as one plain form that works without scripts. */
export function surveyForm(
  s: SurveyData,
  escapeHtml: (t: string) => string,
  typed: Record<string, string> = {},
): string {
  const rows = s.questions.map((q) => {
    const was = typed[q.id] ?? '';
    const label = escapeHtml(q.label) + (q.required ? ' *' : '');
    if (q.type === 'text') {
      return `<p><label>${label}<br><textarea name="${q.id}" rows="3" maxlength="2000"${q.required ? ' required' : ''} style="font:inherit;width:100%;box-sizing:border-box">${escapeHtml(was)}</textarea></label></p>`;
    }
    const many = q.type === 'choices';
    const picked = was.split('\n');
    const picks = (RANGE[q.type] ?? q.options.map((o): [string, string] => [o, o]))
      .map(
        ([value, shown]) =>
          `<label style="display:inline-block;margin:.2em .8em .2em 0"><input type="${many ? 'checkbox' : 'radio'}" name="${q.id}${many ? '[]' : ''}" value="${escapeHtml(value)}"${picked.includes(value) ? ' checked' : ''}${q.required && !many ? ' required' : ''}> ${escapeHtml(shown)}</label>`,
      )
      .join('');
    const ends = ENDS[q.type];
    return `<fieldset style="border:0;padding:0;margin:1.2em 0"><legend>${label}</legend>${picks}${ends === undefined ? '' : `<div style="color:#666;font-size:14px">${ends}</div>`}</fieldset>`;
  });
  return `<form method="post">${rows.join('')}<button type="submit">Send</button></form>`;
}

/** The answers that belong to the survey, and the first question that still needs one. */
export function surveyAnswers(
  s: SurveyData,
  fields: Record<string, string>,
): { answers: Record<string, string>; missing: string | null } {
  const answers: Record<string, string> = {};
  let missing: string | null = null;
  for (const q of s.questions) {
    const a = (fields[q.type === 'choices' ? `${q.id}[]` : q.id] ?? '').trim();
    if (a !== '') answers[q.id] = a.slice(0, 2500);
    else if (q.required) missing ??= q.label;
  }
  if (missing === null && Object.keys(answers).length === 0) missing = s.questions[0]?.label ?? '';
  return { answers, missing };
}
