import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@xyflow/react/dist/style.css';
import './styles.css';
import { startLanguage } from './language.js';

const root = document.getElementById('root');
if (root !== null) {
  // Screens name their buttons and tabs as they load, so the words come first.
  void startLanguage()
    .then(() => import('./App.js'))
    .then(({ App }) => {
      createRoot(root).render(
        <StrictMode>
          <App />
        </StrictMode>,
      );
    });
}
