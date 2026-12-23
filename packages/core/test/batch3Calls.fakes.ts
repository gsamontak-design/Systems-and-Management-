import type { ChatModel } from '../src/ai/model.js';
import type { Listener } from '../src/calls/listen.js';

export const VISIT =
  'Just visited Priya Shah at Northwind Bakery. She is the new operations manager. ' +
  'Her number is 07700 900456. They want a quote for twenty boxes, their budget is £2000. ' +
  'I promised to send the quote by Friday.';

/** What a good model answers about VISIT. */
export const FACTS = {
  person: {
    firstName: 'Priya',
    lastName: 'Shah',
    email: '',
    phone: '07700 900456',
    company: 'Northwind Bakery',
    jobTitle: 'operations manager',
    address: '',
    sentence: 'Just visited Priya Shah at Northwind Bakery.',
  },
  tasks: [
    {
      title: 'Send the quote',
      when: 'by Friday',
      sentence: 'I promised to send the quote by Friday.',
    },
  ],
  deal: {
    amount: '2000',
    closes: '',
    sentence: 'They want a quote for twenty boxes, their budget is £2000.',
  },
};

/** A model that answers each kind of question with what it was given. */
export function fakeModel(
  answers: { summary?: string; facts?: unknown; happened?: unknown } = {},
): ChatModel & { asked: string[] } {
  const asked: string[] = [];
  return {
    name: 'fake',
    asked,
    chat: (messages) => {
      const all = messages.map((m) => m.content).join('\n');
      asked.push(all);
      const content = all.includes('numbered list of things')
        ? JSON.stringify(answers.happened ?? { happened: [] })
        : all.includes('pick out facts')
          ? JSON.stringify(answers.facts ?? FACTS)
          : (answers.summary ?? 'Priya wants a quote for twenty boxes.');
      return Promise.resolve({ content, toolCalls: [] });
    },
  };
}

export const fakeListener = (text: string | (() => Promise<string>)): Listener => ({
  status: () =>
    Promise.resolve({
      ready: true,
      problem: null,
      languages: [{ id: 'en_GB', installed: true }],
      best: 'en_GB',
    }),
  write: () => (typeof text === 'string' ? Promise.resolve(text) : text()),
  install: () => Promise.resolve(),
});
