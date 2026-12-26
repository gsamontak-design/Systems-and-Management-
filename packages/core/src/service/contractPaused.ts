// On its own, without imports: contracts.ts and contractUse.ts are loaded in either order.

/** A column with a contract's pauses (the contract is `s`). */
export const PAUSES = `(SELECT json_group_array(json_array(p.from_on, p.until_on)) FROM contract_pauses p
  WHERE p.contract_id = s.id) AS pauses`;

/** Does a pause of the contract hold this day? */
export const pausedOn = (c: { pauses?: string }, date: string): boolean =>
  (JSON.parse(c.pauses ?? '[]') as [string, string][]).some(
    ([from, to]) => date >= from && date <= to,
  );
