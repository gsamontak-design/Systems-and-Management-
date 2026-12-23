import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  can,
  findCompanyByName,
  findContactByEmail,
  parseInput,
  seenBy,
  userForAddonKey,
  type Contact,
  type Ctx,
} from '@sam/core';
import { performOperation, type AppOptions } from './api.js';
import { bearerToken, HttpError, parseJsonObject, sendJson } from './http.js';

const text = (max: number) => z.string().trim().max(max).default('');
const personSchema = z
  .object({
    firstName: text(100),
    lastName: text(100),
    email: text(254),
    phone: text(50),
    company: text(200),
    note: text(5000),
  })
  .strict()
  .refine((p) => p.email !== '' || p.firstName !== '' || p.lastName !== '', {
    error: 'give a name or an email address',
  });

/**
 * POST /add-on/person: the browser add-on saves one person. Everything goes through the same
 * operations as the screens, so its person's role, limits and hidden fields count here too.
 * Nobody is signed up for marketing. There are no CORS headers on purpose: the add-on may read
 * the answer because of its own permission for this address, and no website may.
 */
export async function savePersonFromAddon(
  ctx: Ctx,
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer,
  options: AppOptions,
): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw new HttpError(405, 'Use POST');
  }
  const user = userForAddonKey(ctx, bearerToken(req), req.headers.origin);
  const p = parseInput(personSchema, parseJsonObject(body), 'person');
  const use = (name: string, args: Record<string, unknown>) =>
    performOperation(ctx, user, name, args, options);
  const known = await seenBy(ctx, user, (c) =>
    p.email === '' ? null : findContactByEmail(c, p.email),
  );
  const companyId = async () =>
    p.company === '' || !can(user, 'write')
      ? null
      : ((await seenBy(ctx, user, (c) => findCompanyByName(c, p.company))) ??
        ((await use('createCompany', { company: { name: p.company } })) as { id: string }).id);
  let id: string;
  if (known === null) {
    const company = await companyId();
    const contact = (await use('createContact', {
      contact: {
        source: 'browser add-on',
        ...filled(p),
        ...(company === null ? {} : { companyId: company }),
      },
    })) as Contact;
    id = contact.id;
  } else {
    id = known.id;
    // What is filled in already is probably better than what stands on a page.
    const patch: Record<string, unknown> = Object.fromEntries(
      Object.entries(filled(p)).filter(([k]) => known[k as keyof Contact] === null),
    );
    const company = known.companyId === null ? await companyId() : null;
    if (company !== null) patch.companyId = company;
    if (Object.keys(patch).length > 0) await use('updateContact', { id, patch });
  }
  if (p.note !== '') await use('addNote', { note: { contactId: id, body: p.note } });
  sendJson(res, known === null ? 201 : 200, { id, known: known !== null });
}

const filled = ({ firstName, lastName, email, phone }: z.output<typeof personSchema>) =>
  Object.fromEntries(
    Object.entries({ firstName, lastName, email, phone }).filter(([, v]) => v !== ''),
  );
