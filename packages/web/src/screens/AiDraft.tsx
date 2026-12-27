import { ActionButton } from '../kit.js';
import { call } from '../api.js';

/** Lets the AI write a first answer to a conversation; a person reads it and sends it. */
export function AiDraftButton({
  id,
  can,
  onDraft,
}: {
  id: string;
  can: (op: string) => boolean;
  onDraft: (text: string) => void;
}) {
  return can('draftMailReply') ? (
    <ActionButton
      label="Draft with AI"
      run={async () => {
        onDraft((await call<{ draft: string }>('draftMailReply', { id })).draft);
      }}
    />
  ) : null;
}
