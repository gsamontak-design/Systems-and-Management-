import { describe, expect, it } from 'vitest';
import type { Ctx } from '../src/crm/context.js';
import { isSamError } from '../src/errors.js';
import {
  base32Decode,
  base32Encode,
  matchTotp,
  newTotpSecret,
  otpauthUri,
  totpCode,
  totpStep,
} from '../src/security/totp.js';
import { listAudit } from '../src/team/audit.js';
import {
  confirmTwoStep,
  resetTwoStep,
  setTwoStepRequired,
  startTwoStep,
  turnOffTwoStep,
  twoStepRequired,
  twoStepSetupNeeded,
  twoStepStatus,
} from '../src/team/twoStep.js';
import { actorFor, createFirstOwner, createUser, getUser, login } from '../src/team/users.js';
import { makeCtx, type TestCtx } from './helpers.js';

const PW = 'correct horse battery';
/** The RFC 6238 test secret, "12345678901234567890". */
const RFC = base32Encode(Buffer.from('12345678901234567890'));

function err(fn: () => unknown): { code: string; message: string; needsCode: unknown } {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return { code: e.code, message: e.message, needsCode: e.details?.needsCode };
    throw e;
  }
  throw new Error('expected an error');
}

function team() {
  const ctx = makeCtx();
  const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
  const kim = createUser(asSam, {
    email: 'kim@bloom.example',
    name: 'Kim',
    role: 'staff',
    password: PW,
  });
  const asKim: Ctx = { ...ctx, actor: actorFor(kim) };
  return { ctx, sam, asSam, kim, asKim };
}

const now = (ctx: TestCtx, secret: string) => totpCode(secret, totpStep(ctx.now()));

/** Sets it up for the person `as` acts for; returns the secret and recovery codes. */
function turnOn(as: Ctx, ctx: TestCtx, id: string) {
  const { secret } = startTwoStep(as, id);
  const { recoveryCodes } = confirmTwoStep(as, id, now(ctx, secret));
  ctx.advance(30_000);
  return { secret, recoveryCodes };
}

describe('authenticator codes (RFC 6238)', () => {
  it('match the published test values', () => {
    const at = (s: number) => totpCode(RFC, totpStep(new Date(s * 1000)));
    expect(RFC).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(at(59)).toBe('287082');
    expect(at(1_111_111_109)).toBe('081804');
    expect(at(1_234_567_890)).toBe('005924');
    expect(at(2_000_000_000)).toBe('279037');
  });

  it('allow one step of clock drift either way, never an older or used step', () => {
    const t = new Date(1_234_567_890_000);
    const step = totpStep(t);
    expect(matchTotp(RFC, totpCode(RFC, step - 1), t)).toBe(step - 1);
    expect(matchTotp(RFC, totpCode(RFC, step + 1), t)).toBe(step + 1);
    expect(matchTotp(RFC, totpCode(RFC, step - 2), t)).toBeNull();
    expect(matchTotp(RFC, totpCode(RFC, step), t, step)).toBeNull();
    expect(
      matchTotp(RFC, ` ${totpCode(RFC, step).slice(0, 3)} ${totpCode(RFC, step).slice(3)}`, t),
    ).toBe(step);
    expect(matchTotp(RFC, 'abcdef', t)).toBeNull();
    expect(matchTotp(RFC, '12345', t)).toBeNull();
  });

  it('makes secrets and the address apps read', () => {
    const s = newTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(s)).toHaveLength(20);
    expect(base32Encode(Buffer.from('f'))).toBe('MY');
    expect(() => base32Decode('not base32!')).toThrow();
    expect(otpauthUri('SAM', 'kim@bloom.example', 'ABC')).toBe(
      'otpauth://totp/SAM%3Akim%40bloom.example?secret=ABC&issuer=SAM&algorithm=SHA1&digits=6&period=30',
    );
  });
});

describe('two-step sign-in', () => {
  it('sets up, needs a code to confirm, then asks for a code at sign-in', () => {
    const { ctx, kim, asKim } = team();
    expect(twoStepStatus(ctx, kim.id)).toEqual({
      on: false,
      settingUp: false,
      recoveryCodesLeft: 0,
      requiredForEveryone: false,
    });
    const { secret, uri } = startTwoStep(asKim, kim.id);
    expect(uri).toContain(`secret=${secret}`);
    expect(twoStepStatus(ctx, kim.id).settingUp).toBe(true);
    // Not on until confirmed: the password alone still works.
    expect(login(ctx, 'kim@bloom.example', PW).user.twoStepOn).toBe(false);
    expect(err(() => confirmTwoStep(asKim, kim.id, '000000')).code).toBe('VALIDATION');
    const { recoveryCodes } = confirmTwoStep(asKim, kim.id, now(ctx, secret));
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);
    expect(recoveryCodes[0]).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
    expect(twoStepStatus(ctx, kim.id)).toMatchObject({ on: true, recoveryCodesLeft: 10 });
    expect(getUser(ctx, kim.id).twoStepOn).toBe(true);
    // Only hashes are kept.
    const stored = ctx.db.prepare('SELECT two_step_recovery FROM users WHERE id = ?').get(kim.id);
    expect(JSON.stringify(stored)).not.toContain(recoveryCodes[0]);
    expect(err(() => startTwoStep(asKim, kim.id)).code).toBe('CONFLICT');
    expect(err(() => confirmTwoStep(asKim, kim.id, '123456')).code).toBe('CONFLICT');

    // The code that confirmed it can't be used again to sign in.
    expect(err(() => login(ctx, 'kim@bloom.example', PW, now(ctx, secret))).message).toContain(
      'not right',
    );
    ctx.advance(30_000);
    const missing = err(() => login(ctx, 'kim@bloom.example', PW));
    expect(missing).toMatchObject({ code: 'UNAUTHORIZED', needsCode: true });
    expect(
      err(() => login(ctx, 'kim@bloom.example', 'wrong password', now(ctx, secret))).message,
    ).toBe('Wrong email or password');
    const code = now(ctx, secret);
    expect(login(ctx, 'kim@bloom.example', PW, code).user.id).toBe(kim.id);
    // The same code in the same 30 seconds is refused (replay).
    expect(err(() => login(ctx, 'kim@bloom.example', PW, code)).code).toBe('UNAUTHORIZED');
  });

  it('recovery codes work once each, in any case, with or without the dash', () => {
    const { ctx, kim, asKim } = team();
    const { recoveryCodes } = turnOn(asKim, ctx, kim.id);
    const [first = '', second = ''] = recoveryCodes;
    expect(login(ctx, 'kim@bloom.example', PW, first.toUpperCase()).user.id).toBe(kim.id);
    expect(err(() => login(ctx, 'kim@bloom.example', PW, first)).code).toBe('UNAUTHORIZED');
    expect(login(ctx, 'kim@bloom.example', PW, second.replace('-', '')).user.id).toBe(kim.id);
    expect(twoStepStatus(ctx, kim.id).recoveryCodesLeft).toBe(8);
  });

  it('locks sign-in after 10 wrong codes, like wrong passwords', () => {
    const { ctx, kim, asKim } = team();
    const { secret } = turnOn(asKim, ctx, kim.id);
    for (let i = 0; i < 10; i++) err(() => login(ctx, 'kim@bloom.example', PW, '000000'));
    expect(err(() => login(ctx, 'kim@bloom.example', PW, now(ctx, secret))).code).toBe(
      'RATE_LIMITED',
    );
    ctx.advance(16 * 60_000);
    expect(login(ctx, 'kim@bloom.example', PW, now(ctx, secret)).user.id).toBe(kim.id);
    expect(listAudit(ctx, { action: 'login.failed' }).items[0]?.summary).toContain('code');
  });

  it('turns off with a code or the password; wrong tries are limited', () => {
    const { ctx, kim, asKim, asSam } = team();
    const { secret } = turnOn(asKim, ctx, kim.id);
    expect(err(() => turnOffTwoStep(asSam, kim.id, { password: PW })).code).toBe('FORBIDDEN');
    expect(err(() => turnOffTwoStep(asKim, kim.id, {})).code).toBe('VALIDATION');
    expect(err(() => turnOffTwoStep(asKim, kim.id, { password: 'nope nope' })).code).toBe(
      'VALIDATION',
    );
    expect(turnOffTwoStep(asKim, kim.id, { code: now(ctx, secret) }).on).toBe(false);
    expect(login(ctx, 'kim@bloom.example', PW).user.twoStepOn).toBe(false);
    turnOn(asKim, ctx, kim.id);
    expect(turnOffTwoStep(asKim, kim.id, { password: PW })).toMatchObject({
      on: false,
      settingUp: false,
    });
    // Cancelling a setup that was never confirmed needs nothing.
    startTwoStep(asKim, kim.id);
    expect(turnOffTwoStep(asKim, kim.id, {}).settingUp).toBe(false);
    startTwoStep(asKim, kim.id);
    for (let i = 0; i < 10; i++) err(() => confirmTwoStep(asKim, kim.id, '000000'));
    expect(err(() => startTwoStep(asKim, kim.id)).code).toBe('RATE_LIMITED');
    const log = listAudit(ctx, { objectId: kim.id }).items.map((e) => e.action);
    expect(log.filter((a) => a.startsWith('user.two_step'))).toEqual([
      'user.two_step_off',
      'user.two_step_off',
      'user.two_step_on',
      'user.two_step_off',
      'user.two_step_on',
    ]);
  });

  it('an owner can reset it for someone locked out, and require it for everyone', () => {
    const { ctx, sam, kim, asSam, asKim } = team();
    turnOn(asKim, ctx, kim.id);
    expect(err(() => resetTwoStep(asKim, kim.id)).code).toBe('FORBIDDEN');
    expect(err(() => resetTwoStep(asSam, 'nobody')).code).toBe('NOT_FOUND');
    expect(resetTwoStep(asSam, kim.id).twoStepOn).toBe(false);
    expect(login(ctx, 'kim@bloom.example', PW).user.id).toBe(kim.id);
    const [reset] = listAudit(ctx, { action: 'user.two_step_reset' }).items;
    expect(reset).toMatchObject({ actorName: 'Sam', objectId: kim.id });

    expect(err(() => setTwoStepRequired(asKim, true)).code).toBe('FORBIDDEN');
    expect(err(() => setTwoStepRequired(asSam, true)).message).toContain('yourself first');
    turnOn(asSam, ctx, sam.id);
    expect(setTwoStepRequired(asSam, true)).toBe(true);
    expect(twoStepRequired(ctx)).toBe(true);
    expect(twoStepSetupNeeded(ctx, getUser(ctx, kim.id))).toBe(true);
    expect(twoStepSetupNeeded(ctx, getUser(ctx, sam.id))).toBe(false);
    expect(twoStepStatus(ctx, kim.id).requiredForEveryone).toBe(true);
    expect(setTwoStepRequired(asSam, false)).toBe(false);
    expect(twoStepSetupNeeded(ctx, getUser(ctx, kim.id))).toBe(false);
  });
});
