import {
  bankWayFor,
  bookingPapers,
  changeMembership,
  changeVisits,
  chargeNoShow,
  createGiftCard,
  defaultCurrency,
  fillWaits,
  getBookingMore,
  getPayWays,
  getRelayConnection,
  giftCards,
  joinWaitingList,
  leaveWaitingList,
  listBookingCards,
  listBookings,
  listContractTemplates,
  listOffers,
  listPrepaid,
  listWaits,
  markNoShow,
  paymentsOnWay,
  preparePayLinks,
  publishBookingPages,
  publishFormStates,
  publishLandingPages,
  relayPublicBaseUrl,
  saveBookingMore,
  saveOffer,
  savePayWays,
  sellOffer,
  sellOnline,
  stopGiftCard,
  stripeStatus,
  useGiftCard,
} from '@sam/core';
import { as, bool, checked, goLive, obj, optStr, str, type Operation } from '../opkit.js';
import { mailbox } from './money.js';
import { z } from 'zod';

const fetchOf = (o: { fetch?: typeof fetch }) => o.fetch ?? globalThis.fetch;

/** Customers who come back: more on a booking, packs, memberships, gift cards, ways to pay. */
export const regularOps: Record<string, Operation> = {
  // ---- More on a booking ----
  bookingMore: {
    permission: 'read',
    reads: true,
    run: (c, a) => ({
      more: getBookingMore(c, str(a, 'pageId')),
      templates: listContractTemplates(c).map((t) => ({ id: t.id, name: t.name })),
      waits: listWaits(c, str(a, 'pageId')),
      currency: defaultCurrency(c),
      stripe: stripeStatus(c).connected,
    }),
  },
  saveBookingMore: {
    permission: 'write',
    run: async (c, a) => {
      const saved = saveBookingMore(c, str(a, 'pageId'), as(obj(a, 'more')));
      await goLive(c, (x) => publishBookingPages(x));
      return saved;
    },
  },
  /** What the list of bookings shows besides: papers, saved cards, and who was just here. */
  bookingExtras: {
    permission: 'read',
    reads: true,
    run: (c) => {
      const now = c.now().getTime();
      return {
        papers: bookingPapers(c),
        cards: listBookingCards(c),
        recent: listBookings(c, { from: new Date(now - 14 * 86_400_000), to: new Date(now) })
          .filter((b) => b.status === 'confirmed' || b.noShowAt !== null)
          .reverse(),
      };
    },
  },
  joinWaitingList: {
    permission: 'write',
    run: (c, a) => {
      joinWaitingList(c, as(obj(a, 'wait')));
      return { booked: fillWaits(c).length };
    },
  },
  leaveWaitingList: {
    permission: 'write',
    run: (c, a) => {
      leaveWaitingList(c, str(a, 'id'));
    },
  },
  markNoShow: {
    permission: 'write',
    run: (c, a) => markNoShow(c, str(a, 'id'), bool(a, 'missed')),
  },
  chargeNoShow: {
    permission: 'write',
    run: (c, a, { options }) => chargeNoShow(c, mailbox(options), str(a, 'id'), fetchOf(options)),
  },

  // ---- Packs, memberships and gift cards ----
  offers: {
    permission: 'read',
    reads: true,
    run: (c) => {
      const conn = getRelayConnection(c);
      return {
        currency: defaultCurrency(c),
        stripe: stripeStatus(c).connected,
        offers: listOffers(c).map((o) => ({
          ...o,
          address:
            o.formId === null || conn === null ? null : `${relayPublicBaseUrl(conn)}/p/${o.formId}`,
        })),
      };
    },
  },
  saveOffer: {
    permission: 'write',
    run: (c, a) => {
      const o = saveOffer(c, as(obj(a, 'offer')), optStr(a, 'id'));
      // What it costs online follows.
      return o.formId === null || !o.active ? o : sellOnline(c, o.id);
    },
  },
  sellOnline: {
    permission: 'write',
    run: async (c, a, { options }) => {
      const o = sellOnline(c, str(a, 'id'));
      await preparePayLinks(c, fetchOf(options));
      await goLive(c, async (x) => {
        await publishFormStates(x, fetchOf(options));
        await publishLandingPages(x, fetchOf(options));
      });
      return o;
    },
  },
  prepaid: {
    permission: 'read',
    reads: true,
    run: (c, a) => listPrepaid(c, optStr(a, 'contactId') ?? null),
  },
  sellOffer: { permission: 'write', run: (c, a) => sellOffer(c, as(obj(a, 'sale'))) },
  changeVisits: {
    permission: 'write',
    run: (c, a) => changeVisits(c, str(a, 'id'), bool(a, 'back') ? -1 : 1, optStr(a, 'note')),
  },
  changeMembership: {
    permission: 'write',
    run: (c, a) =>
      changeMembership(
        c,
        str(a, 'id'),
        checked(z.enum(['pause', 'resume', 'stop']), a.what, 'what to do'),
      ),
  },
  giftCards: { permission: 'read', reads: true, run: (c) => giftCards(c) },
  createGiftCard: { permission: 'write', run: (c, a) => createGiftCard(c, as(obj(a, 'card'))) },
  stopGiftCard: {
    permission: 'write',
    run: (c, a) => stopGiftCard(c, str(a, 'id'), bool(a, 'stopped')),
  },
  useGiftCard: {
    permission: 'write',
    run: (c, a) => useGiftCard(c, str(a, 'invoiceId'), str(a, 'code')),
  },

  // ---- Ways to pay on Stripe's page ----
  payWays: {
    permission: 'read',
    reads: true,
    run: (c) => ({
      ways: getPayWays(c),
      currency: defaultCurrency(c),
      bank: bankWayFor(defaultCurrency(c)) !== null,
      stripe: stripeStatus(c).connected,
    }),
  },
  savePayWays: { permission: 'configure', run: (c, a) => savePayWays(c, as(obj(a, 'ways'))) },
  paymentsOnWay: { permission: 'read', reads: true, run: (c) => paymentsOnWay(c) },
};
