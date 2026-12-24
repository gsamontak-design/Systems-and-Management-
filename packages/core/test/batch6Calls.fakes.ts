import type { LineCall, LineNumber, NumberSetup, PhoneLine } from '../src/calls/phoneLine.js';

const hex = (n: number) => n.toString(16).padStart(32, '0');
export const NUMBER = '+442079460000';
export const NUMBER_SID = `PN${hex(1)}`;
export const EMPTY: NumberSetup = {
  voiceUrl: '',
  voiceMethod: 'POST',
  voiceFallbackUrl: '',
  voiceFallbackMethod: 'POST',
  voiceApplicationSid: '',
  trunkSid: '',
};

interface Pretend extends LineCall {
  to: string;
  parent: string | null;
  twiml: string;
}

/** A pretend Twilio: tests say what the phones do. */
export function fakeLine() {
  let next = 1;
  const calls = new Map<string, Pretend>();
  const asked: string[] = [];
  const recordings = new Map<string, string[]>();
  const sounds = new Map<string, Buffer>();
  const deleted: string[] = [];
  const flows: { id: string; definition: unknown }[] = [];
  const setups: { sid: string; setup: NumberSetup }[] = [];
  const numbers: LineNumber[] = [
    {
      sid: NUMBER_SID,
      number: NUMBER,
      name: 'Office',
      setup: { ...EMPTY, voiceUrl: 'https://old.example/voice' },
    },
  ];
  const add = (c: Partial<Pretend>): string => {
    const sid = `CA${hex(next++)}`;
    calls.set(sid, {
      sid,
      status: 'queued',
      from: NUMBER,
      to: '',
      startedAt: null,
      seconds: 0,
      costMicros: null,
      currency: null,
      parent: null,
      twiml: '',
      ...c,
    });
    return sid;
  };
  const of = (sid: string): Pretend => {
    const c = calls.get(sid);
    if (c === undefined) throw new Error('Twilio does not know this call');
    return c;
  };
  const line: PhoneLine = {
    numbers: () => Promise.resolve(numbers.map((n) => ({ ...n }))),
    call: (c) => {
      asked.push(`call ${c.to}`);
      return Promise.resolve(add({ to: c.to, from: c.from, twiml: c.twiml }));
    },
    get: (sid) => {
      asked.push('get');
      return Promise.resolve({ ...of(sid) });
    },
    through: (sid) => Promise.resolve([...calls.values()].filter((c) => c.parent === sid)),
    incoming: (to, since) => {
      asked.push('incoming');
      return Promise.resolve(
        [...calls.values()]
          .filter((c) => c.to === to && c.startedAt !== null && c.startedAt >= since)
          .reverse(),
      );
    },
    change: (sid, twiml) => {
      of(sid).twiml = twiml;
      return Promise.resolve();
    },
    end: (sid) => {
      asked.push(`end ${of(sid).to}`);
      const c = of(sid);
      c.status = c.status === 'in-progress' ? 'completed' : 'canceled';
      return Promise.resolve();
    },
    recordings: (sid) => Promise.resolve(recordings.get(sid) ?? []),
    sound: (sid) => Promise.resolve(sounds.get(sid) ?? null),
    sides: () => Promise.resolve(null),
    deleteRecording: (sid) => {
      deleted.push(sid);
      return Promise.resolve();
    },
    recordingUrl: (sid) => `https://api.twilio.com/${sid}.mp3`,
    setNumber: (sid, setup) => {
      setups.push({ sid, setup });
      const n = numbers.find((x) => x.sid === sid);
      if (n !== undefined) n.setup = setup;
      return Promise.resolve();
    },
    saveFlow: (id, _name, definition) => {
      const made = id ?? `FW${hex(flows.length + 1)}`;
      flows.push({ id: made, definition });
      return Promise.resolve(made);
    },
    flowUrl: (id) => `https://webhooks.twilio.com/v1/Accounts/AC/Flows/${id}`,
  };
  return {
    line,
    calls,
    asked,
    recordings,
    sounds,
    deleted,
    flows,
    setups,
    numbers,
    add,
    last: () => {
      const c = [...calls.values()].at(-1);
      if (c === undefined) throw new Error('Nobody was called');
      return c;
    },
  };
}

/** Two sides, 8000 samples a second: each number is how loud that side is for a second. */
export function twoSides(first: number[], second: number[]): Buffer {
  const samples = Buffer.alloc(first.length * 8000 * 4);
  for (let i = 0; i < first.length * 8000; i++) {
    const s = Math.floor(i / 8000);
    const wave = i % 2 === 0 ? 1 : -1;
    samples.writeInt16LE((first[s] ?? 0) * wave, i * 4);
    samples.writeInt16LE((second[s] ?? 0) * wave, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + samples.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(8000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(4, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(samples.length, 40);
  return Buffer.concat([h, samples]);
}
