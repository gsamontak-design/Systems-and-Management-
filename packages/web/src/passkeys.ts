import { call } from './api.js';

/** Passkeys in the browser: turning SAM's questions and the device's answers into plain text. */
const toText = (data: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(data)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

function toBytes(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export const passkeysWork = (): boolean =>
  typeof window.PublicKeyCredential === 'function' && window.isSecureContext;

/** Browsers tie passkeys to a name, so SAM must be open at "localhost", not 127.0.0.1. */
export const atLocalhost = (): boolean => window.location.hostname === 'localhost';
export const localhostAddress = (hash: string): string =>
  `http://localhost:${window.location.port}/${hash}`;

async function askDevice(
  work: () => Promise<Credential | null>,
): Promise<{ id: string; response: AuthenticatorResponse }> {
  let made: Credential | null;
  try {
    made = await work();
  } catch (e) {
    const already = e instanceof DOMException && e.name === 'InvalidStateError';
    throw new Error(
      already
        ? 'This device already has a passkey for SAM.'
        : 'Nothing happened: it was cancelled or took too long. You can try again.',
      { cause: e },
    );
  }
  if (made === null) throw new Error('This browser can’t use passkeys.');
  const c = made as PublicKeyCredential;
  return { id: toText(c.rawId), response: c.response };
}

export async function makePasskey(name: string, password: string): Promise<void> {
  const o = await call<{
    challenge: string;
    host: string;
    kinds: number[];
    user: { id: string; name: string; label: string };
    have: string[];
  }>('startPasskey');
  const made = await askDevice(() =>
    navigator.credentials.create({
      publicKey: {
        challenge: toBytes(o.challenge),
        rp: { id: o.host, name: 'SAM' },
        user: { id: toBytes(o.user.id), name: o.user.name, displayName: o.user.label },
        pubKeyCredParams: o.kinds.map((alg) => ({ type: 'public-key', alg })),
        excludeCredentials: o.have.map((h) => ({ type: 'public-key', id: toBytes(h) })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        attestation: 'none',
      },
    }),
  );
  const response = made.response as AuthenticatorAttestationResponse;
  const key = response.getPublicKey();
  if (key === null) throw new Error('SAM can’t use this kind of passkey. Try another device.');
  await call('addPasskey', {
    passkey: {
      name,
      password,
      id: made.id,
      clientData: toText(response.clientDataJSON),
      device: toText(response.getAuthenticatorData()),
      publicKey: toText(key),
    },
  });
}

export async function signInWithPasskey(): Promise<void> {
  const o = await call<{ challenge: string; host: string }>('startPasskeyLogin');
  const made = await askDevice(() =>
    navigator.credentials.get({
      publicKey: { challenge: toBytes(o.challenge), rpId: o.host, userVerification: 'required' },
    }),
  );
  const response = made.response as AuthenticatorAssertionResponse;
  await call('passkeyLogin', {
    id: made.id,
    clientData: toText(response.clientDataJSON),
    device: toText(response.authenticatorData),
    signature: toText(response.signature),
  });
}
