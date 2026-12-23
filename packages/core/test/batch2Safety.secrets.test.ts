import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  backupNow,
  createCtx,
  getCalendarFeeds,
  getRelayConnection,
  getSmsAccount,
  initWorkspace,
  keychainStore,
  openWorkspaceDatabase,
  protectSecrets,
  relaySetupRequest,
  saveAppConnection,
  saveCalendarFeeds,
  saveRelayConnection,
  saveSettings,
  saveSmsAccount,
  saveStripeAccount,
  secretStatus,
  stripeStatus,
  type Ctx,
  type KeyStore,
} from '../src/index.js';
import { makeCtx, tempDir } from './helpers.js';

const TOKEN = 'c0ffee00c0ffee00c0ffee00c0ffee00';
const STRIPE = 'sk_test_PlainStripeKey123';
const texts = {
  provider: 'twilio' as const,
  accountSid: `AC${'1'.repeat(32)}`,
  authToken: TOKEN,
  from: '+447700900000',
};

/** A stand-in Keychain. */
function memoryStore(start: string | null = null): KeyStore & { key: string | null } {
  const s = {
    key: start,
    read: () => s.key,
    add: (k: string) => {
      s.key = k;
    },
  };
  return s;
}
const refused: KeyStore = {
  read: () => {
    throw new Error('User interaction is not allowed');
  },
  add: () => undefined,
};

function connectAll(ctx: Ctx) {
  saveSmsAccount(ctx, texts);
  saveStripeAccount(ctx, { secretKey: STRIPE });
  saveCalendarFeeds(ctx, ['https://calendar.example/private-abc/basic.ics']);
  saveAppConnection(ctx, 'slack', { webhookUrl: 'https://hooks.slack.com/services/T/B/x' });
  saveRelayConnection(ctx, {
    url: 'https://relay.example',
    siteId: 'site-1234567890abcdef',
    pullKey: 'pull-key-1234567890abcdef',
  });
}
const raw = (ctx: Ctx) =>
  (ctx.db.prepare('SELECT value FROM workspace_meta').all() as { value: string }[])
    .map((r) => r.value)
    .join('\n');

describe('the keys to connections', () => {
  it('moves plain keys over, and they are in no file afterwards', () => {
    const ws = initWorkspace(tempDir('secrets'), { name: 'Bloom' });
    const db = openWorkspaceDatabase(ws);
    const ctx = createCtx(db);
    connectAll(ctx);
    expect(raw(ctx)).toContain(TOKEN);
    expect(secretStatus(ctx)).toEqual({ encrypted: false, problem: null, enterAgain: [] });

    const store = memoryStore();
    protectSecrets(db, store);
    expect(secretStatus(ctx)).toEqual({ encrypted: true, problem: null, enterAgain: [] });
    expect(getSmsAccount(ctx)?.authToken).toBe(TOKEN);
    expect(stripeStatus(ctx)).toEqual({ connected: true, live: false });
    expect(getCalendarFeeds(ctx)).toEqual(['https://calendar.example/private-abc/basic.ics']);
    expect(getRelayConnection(ctx)?.pullKey).toBe('pull-key-1234567890abcdef');

    const backup = backupNow(ctx, ws);
    const files = [
      ws.path('data', 'sam.sqlite'),
      ws.path('data', 'sam.sqlite-wal'),
      ws.path('backups', backup.name),
    ].map((f) => readFileSync(f).toString('latin1'));
    for (const plain of [TOKEN, STRIPE, 'private-abc', 'pull-key-1234567890', 'hooks.slack.com'])
      expect(files.some((f) => f.includes(plain))).toBe(false);
    db.close();

    // Opening again uses the same key; new keys are encrypted from the start.
    const again = openWorkspaceDatabase(ws);
    const ctx2 = createCtx(again);
    protectSecrets(again, store);
    expect(getSmsAccount(ctx2)?.authToken).toBe(TOKEN);
    saveStripeAccount(ctx2, { secretKey: 'sk_live_AnotherKey1234' });
    expect(raw(ctx2)).not.toContain('sk_live_AnotherKey1234');
    expect(stripeStatus(ctx2)).toEqual({ connected: true, live: true });
    again.close();
  });

  it('on another Mac says which connections to enter again, and takes them', () => {
    const ctx = makeCtx();
    connectAll(ctx);
    protectSecrets(ctx.db, memoryStore());
    protectSecrets(ctx.db, memoryStore()); // a different Keychain
    expect(getSmsAccount(ctx)).toBeNull();
    expect(stripeStatus(ctx)).toEqual({ connected: false });
    expect(getCalendarFeeds(ctx)).toEqual([]);
    expect(secretStatus(ctx).enterAgain).toEqual([
      'Slack',
      'Private calendar links',
      'The website relay',
      'Twilio (texts)',
      'Stripe',
    ]);
    saveSmsAccount(ctx, texts);
    expect(getSmsAccount(ctx)?.authToken).toBe(TOKEN);
    expect(secretStatus(ctx).enterAgain).not.toContain('Twilio (texts)');
  });

  it('keeps working, plainly, when the Keychain says no', () => {
    const ctx = makeCtx();
    connectAll(ctx);
    protectSecrets(ctx.db, refused);
    expect(getSmsAccount(ctx)?.authToken).toBe(TOKEN);
    const s = secretStatus(ctx);
    expect(s.encrypted).toBe(false);
    expect(s.problem).toContain("couldn't use your Mac's Keychain");
    // A store that loses or garbles the key is never trusted with anything.
    for (const bad of [
      { read: () => null, add: () => undefined },
      { read: () => 'nonsense', add: () => undefined },
    ]) {
      protectSecrets(ctx.db, bad);
      expect(secretStatus(ctx).encrypted).toBe(false);
      expect(getSmsAccount(ctx)?.authToken).toBe(TOKEN);
    }
  });

  it('never replaces the relay key while the Keychain is only locked', () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Sam',
      fromEmail: 'sam@bloom.example',
      postalAddress: '1 High St, London',
    });
    const store = memoryStore();
    protectSecrets(ctx.db, store);
    const before = relaySetupRequest(ctx).publicKey;
    protectSecrets(ctx.db, refused);
    expect(() => relaySetupRequest(ctx)).toThrow('Unlock the Keychain');
    protectSecrets(ctx.db, store);
    expect(relaySetupRequest(ctx).publicKey).toEqual(before);
    // Lost for good (another Mac): connecting again makes a new one.
    protectSecrets(ctx.db, memoryStore());
    expect(relaySetupRequest(ctx).publicKey).not.toEqual(before);
  });

  it('notices a changed or swapped secret', () => {
    const ctx = makeCtx();
    connectAll(ctx);
    protectSecrets(ctx.db, memoryStore());
    ctx.db
      .prepare(
        `UPDATE workspace_meta SET value =
           (SELECT value FROM workspace_meta WHERE key = 'stripe_account') WHERE key = 'sms_account'`,
      )
      .run();
    expect(getSmsAccount(ctx)).toBeNull();
    ctx.db
      .prepare("UPDATE workspace_meta SET value = value || 'AAAA' WHERE key = 'stripe_account'")
      .run();
    expect(stripeStatus(ctx)).toEqual({ connected: false });
  });

  it('undoes the move if a copy can not be written', () => {
    const ctx = makeCtx();
    connectAll(ctx);
    ctx.db.exec(
      `CREATE TRIGGER no_stripe BEFORE UPDATE ON workspace_meta WHEN OLD.key = 'stripe_account'
       BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    protectSecrets(ctx.db, memoryStore());
    expect(secretStatus(ctx).problem).toContain('could not finish encrypting');
    expect(raw(ctx)).not.toContain('enc:v1:');
    expect(getSmsAccount(ctx)?.authToken).toBe(TOKEN);
  });
});

describe('the Keychain command', () => {
  it('reads, adds without showing the key to other programs, and tells "none" from "no"', () => {
    const calls: { args: string[]; input: string | undefined }[] = [];
    let answer = { status: 0 as number | null, stdout: 'abc\n' };
    const store = keychainStore('01WS', (args, input) => {
      calls.push({ args, input });
      return answer;
    });
    expect(store.read()).toBe('abc');
    answer = { status: 44, stdout: '' };
    expect(store.read()).toBeNull();
    answer = { status: null, stdout: '' };
    expect(() => store.read()).toThrow('answered null');
    store.add('s3cret');
    expect(calls[0]?.args).toEqual([
      'find-generic-password',
      '-a',
      '01WS',
      '-s',
      'sam-connection-keys',
      '-w',
    ]);
    expect(calls.at(-1)?.args).toEqual(['-i']);
    expect(calls.at(-1)?.input).toBe(
      'add-generic-password -a 01WS -s sam-connection-keys -w s3cret\n',
    );
    expect(() => keychainStore('x -w y')).toThrow('workspace id');
  });
});
