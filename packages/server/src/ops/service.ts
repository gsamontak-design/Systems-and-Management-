import { z } from 'zod';
import {
  assetTickets,
  addHourBlock,
  billTime,
  canChangeTimeEntry,
  deleteTimeEntry,
  getHourlyRate,
  hourBalances,
  listTimeEntries,
  logTime,
  saveHourlyRate,
  timesheet,
  updateTimeEntry,
  addTicketStep,
  createRecurringTicket,
  createTicketTemplate,
  deleteRecurringTicket,
  deleteTicketTemplate,
  getSettings,
  linkTicket,
  listRecurringTickets,
  listTicketTemplates,
  needSettings,
  removeTicketStep,
  saveSettings,
  setRecurringTicketPaused,
  setTicketStepDone,
  solveLinkedTickets,
  ticketFromTemplate,
  updateTicketTemplate,
  availableSlots,
  bookSlot,
  cancelBooking,
  cancelBookingAndLater,
  repeatBooking,
  blockTime,
  listBlockedTimes,
  unblockTime,
  chatMessages,
  chatWidgetSnippet,
  checkServiceTargets,
  createAsset,
  deleteAsset,
  getAsset,
  linkTicketAsset,
  listAssets,
  updateAsset,
  createArticle,
  createSnippet,
  deleteSnippet,
  fillSnippet,
  listSnippets,
  updateSnippet,
  createBookingPage,
  deleteBookingResource,
  listBookingResources,
  pageResources,
  saveBookingResource,
  setPageResources,
  createPortalLink,
  deleteArticle,
  deleteBookingPage,
  getArticle,
  getBookingPage,
  getCalendarFeeds,
  getChat,
  getRelayConnection,
  getServicePolicy,
  getTicketRules,
  mergeTickets,
  saveTicketRules,
  listArticles,
  listBookingPages,
  listBookings,
  listChats,
  listPortalLinks,
  listTickets,
  markChatRead,
  publishBookingPages,
  publishHelpCentre,
  relayPublicBaseUrl,
  noteSent,
  replyAsTeam,
  getChatBot,
  saveChatBot,
  rescheduleBooking,
  revokePortalLink,
  saveCalendarFeeds,
  saveServicePolicy,
  searchArticles,
  SamError,
  sendPortalLink,
  setArticlePublished,
  setChatStatus,
  ticketFromChat,
  updateArticle,
  updateBookingPage,
} from '@sam/core';
import {
  as,
  bool,
  checked,
  goLive,
  num,
  obj,
  optNum,
  optStr,
  str,
  type Operation,
} from '../opkit.js';
import { pushNow } from '../portalPush.js';

const chatStatus = z.enum(['open', 'closed']);
const bookingStatus = z.enum(['confirmed', 'cancelled']);
const isoTime = z.iso.datetime({ offset: true });

/** Chats, the help centre, booking pages, service targets and the customer portal. */
export const serviceOps: Record<string, Operation> = {
  // ---- Snippets ----
  snippets: { permission: 'read', reads: true, run: (c) => listSnippets(c) },
  fillSnippet: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({
      text: fillSnippet(c, str(a, 'id'), typeof a.contactId === 'string' ? a.contactId : null),
    }),
  },
  createSnippet: { permission: 'write', run: (c, a) => createSnippet(c, as(obj(a, 'snippet'))) },
  updateSnippet: {
    permission: 'write',
    run: (c, a) => updateSnippet(c, str(a, 'id'), as(obj(a, 'snippet'))),
  },
  deleteSnippet: {
    permission: 'write',
    run: (c, a) => {
      deleteSnippet(c, str(a, 'id'));
    },
  },

  // ---- Website chat ----
  chats: {
    permission: 'read',
    reads: true,
    run: (c, a) =>
      listChats(
        c,
        a.status === undefined ? {} : { status: checked(chatStatus, a.status, 'status') },
      ),
  },
  chat: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const id = str(a, 'id');
      return { chat: getChat(c, id), messages: chatMessages(c, id) };
    },
  },
  replyToChat: {
    permission: 'write',
    run: (c, a) => {
      const team = optStr(a, 'teamText') ?? null;
      const reply = replyAsTeam(c, str(a, 'id'), str(a, 'text'), team);
      noteSent(c, 'chat', str(a, 'id'), team ?? str(a, 'text'));
      return reply;
    },
  },
  chatBot: { permission: 'read', reads: true, run: (c) => getChatBot(c) },
  saveChatBot: { permission: 'configure', run: (c, a) => saveChatBot(c, as(a)) },
  markChatRead: { permission: 'write', run: (c, a) => markChatRead(c, str(a, 'id')) },
  setChatStatus: {
    permission: 'write',
    run: (c, a) => setChatStatus(c, str(a, 'id'), checked(chatStatus, a.status, 'status')),
  },
  ticketFromChat: {
    permission: 'write',
    run: (c, a) => ticketFromChat(c, str(a, 'id'), as(obj(a, 'ticket'))),
  },
  chatSnippet: {
    permission: 'read',
    reads: true,
    run: (c) => (getRelayConnection(c) === null ? null : chatWidgetSnippet(c)),
  },

  // ---- Help centre ----
  articles: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const text = typeof a.search === 'string' ? a.search.trim() : '';
      if (text !== '') return searchArticles(c, text, { limit: 50 }).map((m) => m.article);
      return listArticles(c);
    },
  },
  article: { permission: 'read', reads: true, run: (c, a) => getArticle(c, str(a, 'id')) },
  createArticle: { permission: 'write', run: (c, a) => createArticle(c, as(obj(a, 'article'))) },
  updateArticle: {
    permission: 'write',
    run: (c, a) => updateArticle(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  publishArticle: {
    permission: 'write',
    run: async (c, a) => {
      const article = setArticlePublished(c, str(a, 'id'), bool(a, 'published'));
      return { article, live: await goLive(c, (x) => publishHelpCentre(x)) };
    },
  },
  deleteArticle: {
    permission: 'write',
    run: (c, a) => {
      deleteArticle(c, str(a, 'id'));
    },
  },
  helpCentreAddress: {
    permission: 'read',
    reads: true,
    run: (c) => {
      const conn = getRelayConnection(c);
      return conn === null ? null : `${relayPublicBaseUrl(conn)}/help`;
    },
  },

  // ---- Bookings ----
  bookingPages: { permission: 'read', reads: true, run: (c) => listBookingPages(c) },
  bookingPage: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const page = getBookingPage(c, str(a, 'id'));
      const conn = getRelayConnection(c);
      return {
        page,
        slots: availableSlots(
          c,
          page.id,
          a.from === undefined ? {} : { from: new Date(checked(isoTime, a.from, 'first day')) },
        ).slice(0, 40),
        address: conn === null ? null : `${relayPublicBaseUrl(conn)}/book/${page.slug}`,
      };
    },
  },
  bookingResources: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const pageId = optStr(a, 'pageId');
      return {
        resources: listBookingResources(c),
        uses: pageId === undefined ? [] : (pageResources(c).get(pageId) ?? []),
      };
    },
  },
  saveBookingResource: {
    permission: 'write',
    run: async (c, a) => {
      const saved = saveBookingResource(c, as(obj(a, 'resource')), optStr(a, 'id'));
      await goLive(c, (x) => publishBookingPages(x));
      return saved;
    },
  },
  deleteBookingResource: {
    permission: 'write',
    run: (c, a) => {
      deleteBookingResource(c, str(a, 'id'));
    },
  },
  setPageResources: {
    permission: 'write',
    run: async (c, a) => {
      const uses = setPageResources(c, str(a, 'pageId'), as(a.uses));
      await goLive(c, (x) => publishBookingPages(x));
      return uses;
    },
  },
  createBookingPage: {
    permission: 'write',
    run: (c, a) => createBookingPage(c, as(obj(a, 'page'))),
  },
  updateBookingPage: {
    permission: 'write',
    run: (c, a) => updateBookingPage(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteBookingPage: {
    permission: 'write',
    run: (c, a) => {
      deleteBookingPage(c, str(a, 'id'));
    },
  },
  publishBookingPages: {
    permission: 'write',
    run: async (c) => ({ live: await goLive(c, (x) => publishBookingPages(x)) }),
  },
  bookings: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const days = optNum(a, 'days') ?? 60;
      const now = c.now().getTime();
      return listBookings(c, {
        from: new Date(now - 86_400_000),
        to: new Date(now + days * 86_400_000),
        ...(a.status === undefined ? {} : { status: checked(bookingStatus, a.status, 'status') }),
        ...(typeof a.contactId === 'string' ? { contactId: a.contactId } : {}),
      });
    },
  },
  book: {
    permission: 'write',
    run: (c, a) => bookSlot(c, as(obj(a, 'booking'))),
  },
  blockedTimes: { permission: 'read', reads: true, run: (c) => listBlockedTimes(c) },
  /** For whoever asks, unless they say it is for everyone. */
  blockTime: {
    permission: 'write',
    run: async (c, a, { user }) => {
      const made = blockTime(c, { userId: user.id, ...obj(a, 'time') } as never);
      await goLive(c, (x) => publishBookingPages(x));
      return made;
    },
  },
  unblockTime: {
    permission: 'write',
    run: async (c, a) => {
      unblockTime(c, str(a, 'id'));
      await goLive(c, (x) => publishBookingPages(x));
    },
  },
  repeatBooking: {
    permission: 'write',
    run: (c, a) => {
      const { made, skipped } = repeatBooking(c, str(a, 'id'), as(obj(a, 'repeat')));
      return { made: made.length, skipped };
    },
  },
  cancelBookingAndLater: {
    permission: 'write',
    run: (c, a) => ({ cancelled: cancelBookingAndLater(c, str(a, 'id'), optStr(a, 'reason')) }),
  },
  cancelBooking: {
    permission: 'write',
    run: (c, a) =>
      cancelBooking(c, str(a, 'id'), {
        by: 'team',
        ...(typeof a.reason === 'string' && a.reason.trim() !== '' ? { reason: a.reason } : {}),
      }),
  },
  rescheduleBooking: {
    permission: 'write',
    run: (c, a) => rescheduleBooking(c, str(a, 'id'), checked(isoTime, a.start, 'new time')),
  },
  calendarFeeds: { permission: 'configure', reads: true, run: (c) => getCalendarFeeds(c) },
  saveCalendarFeeds: {
    permission: 'configure',
    run: (c, a) => {
      if (!Array.isArray(a.urls)) throw new SamError('VALIDATION', '"urls" must be a list');
      return saveCalendarFeeds(c, a.urls as string[]);
    },
  },

  // ---- Service targets ----
  servicePolicy: { permission: 'read', reads: true, run: (c) => getServicePolicy(c) },
  saveServicePolicy: {
    permission: 'configure',
    run: (c, a) => saveServicePolicy(c, as(obj(a, 'policy'))),
  },
  ticketRules: { permission: 'read', reads: true, run: (c) => getTicketRules(c) },
  saveTicketRules: { permission: 'configure', run: (c, a) => saveTicketRules(c, a.rules) },
  mergeTickets: {
    permission: 'write',
    run: (c, a, { user }) =>
      mergeTickets(c, str(a, 'primaryId'), str(a, 'duplicateId'), {
        force: a.force === true,
        author: user.name,
      }),
  },
  /** Days the business is closed; the website stops offering them at once. */
  closedDays: {
    permission: 'read',
    reads: true,
    run: (c) => {
      const s = getSettings(c);
      return {
        days: s?.closedDays ?? [],
        hasHours: s?.businessHours !== undefined,
        hours: s?.businessHours,
      };
    },
  },
  saveClosedDays: {
    permission: 'configure',
    run: async (c, a) => {
      needSettings(c);
      const { closedDays } = saveSettings(c, { closedDays: as(a.days ?? []) });
      return { days: closedDays, live: await goLive(c, (x) => publishBookingPages(x)) };
    },
  },
  /** When the business is open (null: always); response targets count only those hours. */
  saveBusinessHours: {
    permission: 'configure',
    run: async (c, a) => {
      needSettings(c);
      const { businessHours } = saveSettings(c, { businessHours: as(a.hours ?? null) });
      return {
        hours: businessHours ?? null,
        live: await goLive(c, (x) => publishBookingPages(x)),
      };
    },
  },
  lateTickets: {
    permission: 'read',
    reads: true,
    run: (c) => {
      checkServiceTargets(c);
      return listTickets(c, { status: ['new', 'open', 'pending'], limit: 500 }).items.filter(
        (t) => t.firstResponseBreachedAt !== null || t.resolutionBreachedAt !== null,
      );
    },
  },

  // ---- Ticket templates, checklists, repeating and linked tickets ----
  ticketTemplates: { permission: 'read', reads: true, run: (c) => listTicketTemplates(c) },
  createTicketTemplate: {
    permission: 'write',
    run: (c, a) => createTicketTemplate(c, as(obj(a, 'template'))),
  },
  updateTicketTemplate: {
    permission: 'write',
    run: (c, a) => updateTicketTemplate(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteTicketTemplate: {
    permission: 'delete',
    run: (c, a) => {
      deleteTicketTemplate(c, str(a, 'id'));
    },
  },
  ticketFromTemplate: {
    permission: 'write',
    run: (c, a) => ticketFromTemplate(c, str(a, 'templateId'), as(obj(a, 'ticket'))),
  },
  addTicketStep: {
    permission: 'write',
    run: (c, a) => addTicketStep(c, str(a, 'ticketId'), str(a, 'text')),
  },
  setTicketStepDone: {
    permission: 'write',
    run: (c, a, { user }) => setTicketStepDone(c, str(a, 'id'), bool(a, 'done'), user.name),
  },
  removeTicketStep: {
    permission: 'write',
    run: (c, a) => {
      removeTicketStep(c, str(a, 'id'));
    },
  },
  recurringTickets: { permission: 'read', reads: true, run: (c) => listRecurringTickets(c) },
  createRecurringTicket: {
    permission: 'write',
    run: (c, a) => createRecurringTicket(c, as(obj(a, 'repeat'))),
  },
  setRecurringTicketPaused: {
    permission: 'write',
    run: (c, a) => setRecurringTicketPaused(c, str(a, 'id'), bool(a, 'paused')),
  },
  deleteRecurringTicket: {
    permission: 'write',
    run: (c, a) => {
      deleteRecurringTicket(c, str(a, 'id'));
    },
  },
  linkTicket: {
    permission: 'write',
    run: (c, a) => linkTicket(c, str(a, 'ticketId'), optStr(a, 'problemId') ?? null),
  },
  solveLinkedTickets: {
    permission: 'write',
    run: (c, a, { user, options }) =>
      solveLinkedTickets(
        c,
        str(a, 'id'),
        { body: str(a, 'body'), author: user.name },
        {
          ...options.channels,
          social: options.fetch === undefined ? {} : { fetch: options.fetch },
        },
      ),
  },

  // ---- Equipment ----
  assets: { permission: 'read', reads: true, run: (c, a) => listAssets(c, as(a)) },
  asset: {
    permission: 'read',
    reads: true,
    run: (c, a) => {
      const asset = getAsset(c, str(a, 'id'));
      return { asset, tickets: assetTickets(c, asset.id) };
    },
  },
  createAsset: { permission: 'write', run: (c, a) => createAsset(c, as(obj(a, 'asset'))) },
  updateAsset: {
    permission: 'write',
    run: (c, a) => updateAsset(c, str(a, 'id'), as(obj(a, 'patch'))),
  },
  deleteAsset: {
    permission: 'delete',
    run: (c, a) => {
      deleteAsset(c, str(a, 'id'));
    },
  },
  linkTicketAsset: {
    permission: 'write',
    run: (c, a) => linkTicketAsset(c, str(a, 'ticketId'), optStr(a, 'assetId') ?? null),
  },
  // ---- Time and prepaid hours ----
  timeEntries: { permission: 'read', reads: true, run: (c, a) => listTimeEntries(c, as(a)) },
  /** Each entry says whether this person may change it (the screen shows Edit only then). */
  timesheet: {
    permission: 'read',
    reads: true,
    run: (c, a, { user }) => {
      const sheet = timesheet(c, optStr(a, 'userId') ?? user.id, optStr(a, 'day'));
      return {
        ...sheet,
        entries: sheet.entries.map((e) => ({ ...e, canChange: canChangeTimeEntry(e, user) })),
      };
    },
  },
  logTime: {
    permission: 'write',
    run: (c, a, { user }) => logTime(c, user.id, as(obj(a, 'entry'))),
  },
  updateTimeEntry: {
    permission: 'write',
    run: (c, a, { user }) => updateTimeEntry(c, str(a, 'id'), as(obj(a, 'patch')), user),
  },
  deleteTimeEntry: {
    permission: 'write',
    run: (c, a, { user }) => {
      deleteTimeEntry(c, str(a, 'id'), user);
    },
  },
  hourBalances: {
    permission: 'read',
    reads: true,
    run: (c, a) => hourBalances(c, optStr(a, 'companyId')),
  },
  addPrepaidHours: { permission: 'write', run: (c, a) => addHourBlock(c, as(obj(a, 'block'))) },
  billTime: { permission: 'write', run: (c, a) => billTime(c, str(a, 'companyId')) },
  hourlyRate: { permission: 'read', reads: true, run: (c) => getHourlyRate(c) },
  saveHourlyRate: { permission: 'configure', run: (c, a) => saveHourlyRate(c, num(a, 'rate')) },

  // ---- Customer portal ----
  portalLinks: {
    permission: 'read',
    reads: true,
    run: (c, a) => listPortalLinks(c, str(a, 'contactId')),
  },
  createPortalLink: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const days = optNum(a, 'days');
      const link = createPortalLink(c, str(a, 'contactId'), days === undefined ? {} : { days });
      return { link, live: (await pushNow(c, options)).live };
    },
  },
  sendPortalLink: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const email = options.channels?.email;
      if (email === undefined) {
        throw new SamError('CONFLICT', 'Connect your mailbox in Settings > Connections first');
      }
      const message = await sendPortalLink(c, email, str(a, 'contactId'));
      await pushNow(c, options);
      return message;
    },
  },
  revokePortalLink: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const link = revokePortalLink(c, str(a, 'id'));
      await pushNow(c, options);
      return link;
    },
  },
};
