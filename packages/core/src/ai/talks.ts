import { BOT_MARK } from '../channels/chatMarks.js';

/** One thing said between a customer and the business, in a ticket, chat, text or email. */
export interface Said {
  id: string;
  /** The page it is on, e.g. "tickets/01J…". */
  record: string;
  contactId: string | null;
  /** From the customer, from a person on the team, or from the AI. */
  from: 'customer' | 'us' | 'ai';
  text: string;
  at: string;
  /** Files that went with it. */
  files: 0 | 1;
}

/** Everything said, one query for each place. Internal notes are left out. */
export const TALKS = [
  `SELECT m.id, 'tickets/' || t.id AS record, t.contact_id AS contactId, m.body AS text, m.created_at AS at, 0 AS files,
     CASE m.kind WHEN 'customer' THEN 'customer' ELSE 'us' END AS "from"
   FROM ticket_messages m JOIN tickets t ON t.id = m.ticket_id WHERE m.kind <> 'note'`,
  `SELECT m.id, 'chats/' || c.id AS record, c.contact_id AS contactId, m.text, m.created_at AS at, 0 AS files,
     CASE WHEN m.direction = 'in' THEN 'customer' WHEN m.text LIKE '${BOT_MARK}%' THEN 'ai' ELSE 'us' END AS "from"
   FROM chat_messages m JOIN chats c ON c.id = m.chat_id`,
  `SELECT m.id, 'inbox/' || c.id AS record, c.contact_id AS contactId, m.body AS text, m.created_at AS at,
     m.attachments <> '[]' AS files,
     CASE WHEN m.kind = 'in' THEN 'customer' WHEN m.body LIKE 'AI: %' OR m.body LIKE 'AI assistant of %' THEN 'ai' ELSE 'us' END AS "from"
   FROM mail_messages m JOIN mail_conversations c ON c.id = m.conversation_id WHERE m.kind <> 'note' AND m.problem IS NULL`,
];

/** What somebody wrote themselves: without the message they answer, and "On … wrote:". */
export function ownWords(text: string): string {
  const end = /^(?:-{2,} ?original message|on .{5,120} wrote:|from: .+|-- ?$)/im.exec(text);
  return (end === null ? text : text.slice(0, end.index))
    .split('\n')
    .filter((l) => !l.startsWith('>'))
    .join('\n')
    .trim();
}
