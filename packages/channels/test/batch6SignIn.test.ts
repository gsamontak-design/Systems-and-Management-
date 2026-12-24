import { describe, expect, it } from 'vitest';
import { explainImapError } from '../src/imap.js';
import { explainSmtpError } from '../src/smtp.js';

describe('a refused sign-in', () => {
  it('speaks of an app password only to who uses one', () => {
    const smtp = Object.assign(new Error('535 no'), { code: 'EAUTH', response: '535 no' });
    expect(explainSmtpError(smtp)).toContain('app password');
    expect(explainSmtpError(smtp, true)).toContain('sign in again in Settings');
    expect(explainSmtpError(smtp, true)).not.toContain('app password');
    const imap = Object.assign(new Error('no'), { authenticationFailed: true });
    expect(explainImapError(imap)).toContain('app password');
    expect(explainImapError(imap, true)).toContain('sign in again in Settings');
  });
});
