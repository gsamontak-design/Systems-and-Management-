import { SamError } from '../errors.js';
import { shopCents } from '../shops/shop.js';
import { parseCsv } from '../util/csv.js';
import type { LifecycleStage } from '../crm/contacts.js';
import { exportDate } from './exportDate.js';

/**
 * Reads the files HubSpot, Mailchimp and Salesforce export themselves, and says of each what is
 * in it. Files are told apart by their columns, so they may have any name; only Mailchimp's
 * keep theirs, because the name is what says who is subscribed.
 */
export const MOVE_SOURCES = ['hubspot', 'mailchimp', 'salesforce'] as const;
export type MoveSource = (typeof MOVE_SOURCES)[number];

interface Row {
  line: number;
  /** The id the other program gave it. */
  ext: string;
  createdAt: string | null;
}
export interface MovedCompany extends Row {
  name: string;
  domain: string | null;
  industry: string | null;
  country: string | null;
  region: string | null;
  postcode: string | null;
}
export interface MovedPerson extends Row {
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  lifecycleStage: LifecycleStage | null;
  companyExt: string | null;
  companyName: string | null;
  /** What the other program says about marketing emails; null when it doesn't say. */
  marketing: 'yes' | 'no' | 'dead' | null;
  marketingAt: string | null;
  note: string | null;
}
export interface MovedDeal extends Row {
  name: string;
  amountCents: number | null;
  currency: string | null;
  pipeline: string;
  stage: string;
  outcome: 'open' | 'won' | 'lost';
  closeDate: string | null;
  contactExts: string[];
  companyExts: string[];
}
export interface MovedItem extends Row {
  kind: 'note' | 'task';
  title: string;
  body: string | null;
  dueAt: string | null;
  done: boolean;
  /** Ids of contacts, companies or deals: Salesforce doesn't say which. */
  about: string[];
}
export type MovedFile = { name: string; columnsLeft: string[]; unread: number[] } & (
  | { what: 'companies'; rows: MovedCompany[] }
  | { what: 'contacts'; rows: MovedPerson[] }
  | { what: 'deals'; rows: MovedDeal[] }
  | { what: 'history'; rows: MovedItem[] }
  | { what: null; rows: [] }
);

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const yes = (v: string | null) => v !== null && /^(true|yes|1)$/i.test(v);
const ids = (v: string | null) =>
  (v ?? '').split(/[;,]/).flatMap((x) => (x.trim() === '' ? [] : [x.trim()]));
/** Exports hold long texts as HTML at times; notes in SAM are plain. */
const plain = (v: string) =>
  v
    .replace(/<br\s*\/?>|<\/(?:p|div|li)>/gi, '\n')
    .replace(/<[a-z/][^>]*>/gi, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();

/** One row, read by column name; it remembers which columns were of use. */
class Cells {
  constructor(
    private readonly at: Map<string, number>,
    private readonly cells: readonly string[],
    private readonly used: Set<string>,
  ) {}
  get(...names: string[]): string | null {
    let found: string | null = null;
    for (const name of names) {
      const i = this.at.get(name);
      if (i === undefined) continue;
      this.used.add(name);
      const v = (this.cells[i] ?? '').trim();
      if (found === null && v !== '') found = v;
    }
    return found;
  }
  date(...names: string[]): string | null {
    const v = this.get(...names);
    return v === null ? null : exportDate(v);
  }
}

const HUBSPOT_STAGES: Record<string, LifecycleStage> = {
  subscriber: 'subscriber',
  lead: 'lead',
  marketingqualifiedlead: 'marketing_qualified',
  salesqualifiedlead: 'sales_qualified',
  opportunity: 'opportunity',
  customer: 'customer',
  evangelist: 'evangelist',
};
const outcomeOf = (stage: string): MovedDeal['outcome'] =>
  /closed ?won/i.test(stage) ? 'won' : /closed ?lost/i.test(stage) ? 'lost' : 'open';
const amountOf = (v: string | null) => (v === null ? null : shopCents(v.replace(/[^\d.-]/g, '')));

type Reader<T extends Row> = (c: Cells, line: number, file: string) => T | null;

const hubspotCompany: Reader<MovedCompany> = (c, line) => {
  const ext = c.get('recordid', 'companyid');
  const name = c.get('companyname', 'name', 'companydomainname');
  if (ext === null || name === null) return null;
  return {
    line,
    ext,
    name,
    domain: c.get('companydomainname', 'websiteurl'),
    industry: c.get('industry'),
    country: c.get('countryregion', 'country'),
    region: c.get('stateregion', 'state'),
    postcode: c.get('postalcode'),
    createdAt: c.date('createdate'),
  };
};
const hubspotPerson: Reader<MovedPerson> = (c, line) => {
  const ext = c.get('recordid', 'contactid');
  if (ext === null) return null;
  const stage = c.get('lifecyclestage');
  return {
    line,
    ext,
    email: c.get('email'),
    firstName: c.get('firstname'),
    lastName: c.get('lastname'),
    phone: c.get('phonenumber', 'mobilephonenumber'),
    lifecycleStage: stage === null ? null : (HUBSPOT_STAGES[squash(stage)] ?? null),
    companyExt: ids(c.get('associatedcompanyids', 'primaryassociatedcompanyid'))[0] ?? null,
    companyName: c.get('companyname', 'associatedcompany'),
    marketing: yes(c.get('unsubscribedfromallemail')) ? 'no' : null,
    marketingAt: null,
    note: null,
    createdAt: c.date('createdate'),
  };
};
const hubspotDeal: Reader<MovedDeal> = (c, line) => {
  const ext = c.get('recordid', 'dealid');
  const name = c.get('dealname');
  if (ext === null || name === null) return null;
  const pipeline = c.get('pipeline') ?? 'Sales Pipeline';
  // HubSpot writes "Closed Won (Sales Pipeline)" when there is more than one.
  const written = c.get('dealstage') ?? 'New';
  const tail = ` (${pipeline})`;
  const stage = written.endsWith(tail) ? written.slice(0, -tail.length) : written;
  return {
    line,
    ext,
    name,
    amountCents: amountOf(c.get('amount')),
    currency: c.get('currency', 'dealcurrencycode'),
    pipeline,
    stage,
    outcome: outcomeOf(stage),
    closeDate: c.date('closedate'),
    contactExts: ids(c.get('associatedcontactids')),
    companyExts: ids(c.get('associatedcompanyids')),
    createdAt: c.date('createdate'),
  };
};
const hubspotItem: Reader<MovedItem> = (c, line) => {
  const task = c.get('tasktitle');
  const body = c.get('notebody', 'callnotes', 'tasknotes', 'meetingdescription', 'emailbody');
  const title = task ?? c.get('calltitle', 'meetingname', 'emailsubject');
  const ext = c.get('recordid');
  if (ext === null || (title === null && body === null)) return null;
  const at = c.date('activitydate', 'createdate');
  return {
    line,
    ext,
    kind: task === null ? 'note' : 'task',
    title: title ?? '',
    body: body === null ? null : plain(body),
    dueAt: task === null ? null : c.date('duedate', 'activitydate'),
    done: /^completed$/i.test(c.get('taskstatus') ?? ''),
    about: [
      ...ids(c.get('associatedcontactids')).map((x) => `contact ${x}`),
      ...ids(c.get('associatedcompanyids')).map((x) => `company ${x}`),
      ...ids(c.get('associateddealids')).map((x) => `deal ${x}`),
    ],
    createdAt: c.date('createdate') ?? at,
  };
};

const mailchimpPerson: Reader<MovedPerson> = (c, line, file) => {
  const email = c.get('emailaddress');
  if (email === null) return null;
  const signedUp = c.date('confirmtime', 'optintime');
  const left = c.date('unsubtime');
  const cleaned = c.date('cleantime');
  // Mailchimp names its files subscribed_…, unsubscribed_…, nonsubscribed_… and cleaned_….
  const status = /(unsubscribed|nonsubscribed|cleaned|subscribed)/i.exec(file)?.[1]?.toLowerCase();
  const marketing =
    status === 'cleaned' || cleaned !== null
      ? 'dead'
      : status === 'unsubscribed' || left !== null
        ? 'no'
        : status === 'subscribed'
          ? 'yes'
          : null;
  return {
    line,
    ext: email.toLowerCase(),
    email,
    firstName: c.get('firstname'),
    lastName: c.get('lastname'),
    phone: c.get('phonenumber', 'phone'),
    lifecycleStage: null,
    companyExt: null,
    companyName: c.get('company'),
    marketing,
    marketingAt: left ?? cleaned ?? signedUp,
    note: c.get('notes'),
    createdAt: signedUp,
  };
};

/** Salesforce ids come with 15 or 18 characters; the first 15 are the same. */
const sf = (v: string | null) => (v === null ? null : v.slice(0, 15));
const gone = (c: Cells) => yes(c.get('isdeleted'));
const salesforceCompany: Reader<MovedCompany> = (c, line) => {
  const ext = sf(c.get('id'));
  const name = c.get('name');
  if (ext === null || name === null || gone(c)) return null;
  return {
    line,
    ext,
    name,
    domain: c.get('website'),
    industry: c.get('industry'),
    country: c.get('billingcountry'),
    region: c.get('billingstate'),
    postcode: c.get('billingpostalcode'),
    createdAt: c.date('createddate'),
  };
};
const salesforcePerson: Reader<MovedPerson> = (c, line) => {
  const ext = sf(c.get('id'));
  // A lead that was converted is in the file of contacts too.
  if (ext === null || gone(c) || yes(c.get('isconverted'))) return null;
  const lead = c.get('status') !== null;
  return {
    line,
    ext,
    email: c.get('email'),
    firstName: c.get('firstname'),
    lastName: c.get('lastname'),
    phone: c.get('phone', 'mobilephone'),
    lifecycleStage: lead ? 'lead' : null,
    companyExt: sf(c.get('accountid')),
    companyName: c.get('company'),
    marketing: yes(c.get('hasoptedoutofemail')) ? 'no' : null,
    marketingAt: null,
    note: c.get('description'),
    createdAt: c.date('createddate'),
  };
};
const salesforceDeal: Reader<MovedDeal> = (c, line) => {
  const ext = sf(c.get('id'));
  const name = c.get('name');
  if (ext === null || name === null || gone(c)) return null;
  const stage = c.get('stagename') ?? 'New';
  const closed = yes(c.get('isclosed'));
  const company = sf(c.get('accountid'));
  const person = sf(c.get('contactid'));
  return {
    line,
    ext,
    name,
    amountCents: amountOf(c.get('amount')),
    currency: c.get('currencyisocode'),
    pipeline: 'Salesforce',
    stage,
    outcome: yes(c.get('iswon')) ? 'won' : closed ? 'lost' : outcomeOf(stage),
    closeDate: c.date('closedate'),
    contactExts: person === null ? [] : [person],
    companyExts: company === null ? [] : [company],
    createdAt: c.date('createddate'),
  };
};
const salesforceItem: Reader<MovedItem> = (c, line) => {
  const ext = sf(c.get('id'));
  const title = c.get('subject', 'title');
  const body = c.get('body', 'description');
  if (ext === null || gone(c) || (title === null && body === null)) return null;
  const due = c.date('activitydate');
  const meeting = c.date('startdatetime', 'activitydatetime');
  const status = c.get('status');
  const about = [c.get('whoid'), c.get('whatid'), c.get('parentid')];
  return {
    line,
    ext,
    kind: status === null ? 'note' : 'task',
    title: title ?? '',
    body: body === null ? null : plain(body),
    dueAt: status === null ? null : due,
    done: yes(c.get('isclosed')) || status === 'Completed',
    about: about.flatMap((x) => (x === null ? [] : [x.slice(0, 15)])),
    createdAt: meeting ?? c.date('createddate'),
  };
};

type Kind = Exclude<MovedFile['what'], null>;
/** Which of the program's files this is, from its columns. */
function kindOf(source: MoveSource, has: (name: string) => boolean): [Kind, Reader<Row>] | null {
  if (source === 'mailchimp') {
    return has('emailaddress') ? ['contacts', mailchimpPerson] : null;
  }
  if (source === 'hubspot') {
    if (!has('recordid') && !has('contactid') && !has('companyid') && !has('dealid')) return null;
    if (has('dealname')) return ['deals', hubspotDeal];
    if (has('firstname') || has('email')) return ['contacts', hubspotPerson];
    if (has('companydomainname')) return ['companies', hubspotCompany];
    return ['notebody', 'callnotes', 'tasktitle', 'calltitle', 'meetingname', 'emailbody'].some(has)
      ? ['history', hubspotItem]
      : null;
  }
  if (!has('id')) return null;
  if (has('stagename')) return ['deals', salesforceDeal];
  if (has('lastname') && (has('accountid') || has('status'))) return ['contacts', salesforcePerson];
  if (has('whoid') || (has('parentid') && has('body'))) return ['history', salesforceItem];
  return has('name') && (has('website') || has('billingcountry') || has('industry'))
    ? ['companies', salesforceCompany]
    : null;
}

export function readExport(source: MoveSource, name: string, csv: string): MovedFile {
  let table: string[][];
  try {
    table = parseCsv(csv);
  } catch (cause) {
    throw new SamError('VALIDATION', `${name} is not a file SAM can read (it must be CSV)`, {
      cause,
    });
  }
  const [head = [], ...lines] = table;
  const at = new Map<string, number>();
  head.forEach((h, i) => {
    if (!at.has(squash(h))) at.set(squash(h), i);
  });
  const found = kindOf(source, (n) => at.has(n));
  if (found === null) return { name, what: null, rows: [], columnsLeft: [], unread: [] };
  const [what, read] = found;
  const used = new Set<string>();
  const unread: number[] = [];
  const rows = lines.flatMap((cells, i) => {
    if (cells.every((c) => c.trim() === '')) return [];
    const row = read(new Cells(at, cells, used), i + 2, name);
    if (row === null) unread.push(i + 2);
    return row ?? [];
  });
  // Only columns with something in them are worth telling about.
  const columnsLeft = head.filter(
    (h, i) => !used.has(squash(h)) && lines.some((c) => (c[i] ?? '').trim() !== ''),
  );
  return { name, what, rows, columnsLeft, unread } as MovedFile;
}
