export type FitRule = 'any' | 'yes' | 'no' | 'least' | 'most' | 'words';

/** Whether an answer is a good one by the owner's rule; null when that can't be told from it. */
export function fitsAnswer(rule: FitRule, value: string, answer: string): boolean | null {
  const said = answer.trim();
  if (said === '') return null;
  switch (rule) {
    case 'any':
      return true;
    case 'yes':
    case 'no': {
      if (/^(?:no idea|not sure)\b/i.test(said)) return null;
      const yes = /^(?:yes|yeah|yep|yup|sure|of course|definitely)\b/i.test(said);
      if (!yes && !/^(?:no|nope|nah|not)\b/i.test(said)) return null;
      return yes === (rule === 'yes');
    }
    case 'least':
    case 'most': {
      const m = /(\d[\d,]*(?:\.\d+)?)(?: ?(k)(?![a-z]))?/i.exec(said);
      if (m?.[1] === undefined) return null;
      const number = Number(m[1].replaceAll(',', '')) * (m[2] === undefined ? 1 : 1000);
      return rule === 'least' ? number >= Number(value) : number <= Number(value);
    }
    case 'words':
      return value
        .split(',')
        .map((w) => w.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .some(
          (w) =>
            w !== '' && new RegExp(`(?<![\\p{L}\\p{N}])${w}(?![\\p{L}\\p{N}])`, 'iu').test(said),
        );
  }
}
