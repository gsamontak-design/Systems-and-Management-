/** What starts a chat message that no person typed. No imports here: many files that need each other use it. */

/** An instant answer: fixed words and links. */
export const BOT_MARK = '🤖 ';
/** In front of every message an AI wrote. There is no setting for it. */
export const AI_MARK = `${BOT_MARK}AI: `;
/** In front of an AI suggestion that someone on the team read and sent. */
export const CHECKED_MARK = `${BOT_MARK}AI, checked by our team: `;
