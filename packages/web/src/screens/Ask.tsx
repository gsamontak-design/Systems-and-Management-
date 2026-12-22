import { ChatPanel, suggestionsFor } from '../assistant.js';
import { Header } from '../ui.js';
import { WebLookup } from './WebLookup.js';

/** Chat with the local AI. It looks things up freely, but changes wait for "Do it". */
export function Ask({ can }: { can: (op: string) => boolean }) {
  return (
    <>
      <Header title="Ask SAM" />
      <section className="card ai-card ask-page">
        <ChatPanel can={can} label="Ask SAM" suggestions={suggestionsFor('general')} />
      </section>
      {can('webLookup') ? <WebLookup /> : null}
    </>
  );
}
