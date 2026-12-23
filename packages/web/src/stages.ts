import { say } from './language.js';

/** A contact's lifecycle stages, in order. */
export const STAGES = [
  'subscriber',
  'lead',
  'marketing_qualified',
  'sales_qualified',
  'opportunity',
  'customer',
  'evangelist',
  'other',
];
export const stageText = (s: string) => say(s.replaceAll('_', ' '));
