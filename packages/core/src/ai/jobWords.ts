/** Words for the jobs of the AI people ask about most; any other is said as it is called. */
const JOBS: Record<string, string> = {
  ask: 'a question to SAM',
  answers: 'a website chat',
  automations: 'an automation',
  moods: 'reading how a customer feels',
  details: 'looking for new details in an email',
  agents: 'an AI agent',
  speed: 'timing how fast it is',
  applyChanges: 'saving what the AI prepared',
  decideChange: 'saying yes or no to the AI',
};
export const jobWords = (job: string): string =>
  JOBS[job] ?? job.replace(/([A-Z])/g, (l) => ` ${l.toLowerCase()}`).trim();
