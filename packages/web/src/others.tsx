import { useEffect, useState } from 'react';
import { call } from './api.js';

const LOOK_AGAIN_MS = 15_000;

/** Who else has this record open now. Shows nothing while you are alone. */
export function OthersOn({ kind, id, writing }: { kind: string; id: string; writing: boolean }) {
  const [others, setOthers] = useState<{ name: string; writing: boolean }[]>([]);
  useEffect(() => {
    let live = true;
    const ask = () => {
      // Only a hint: when it can't be asked, saving still checks.
      call<typeof others>('recordPresence', { kind, id, writing })
        .then((r) => {
          if (live) setOthers(r);
        })
        .catch(() => undefined);
    };
    ask();
    const timer = setInterval(ask, LOOK_AGAIN_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [kind, id, writing]);
  if (others.length === 0) return null;
  return (
    <p role="status" className={others.some((o) => o.writing) ? 'notice' : 'muted'}>
      {others
        .map((o) => `${o.name} ${o.writing ? 'is changing this now' : 'has this open too'}.`)
        .join(' ')}
    </p>
  );
}
