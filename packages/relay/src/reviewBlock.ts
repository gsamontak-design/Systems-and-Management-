/** The reviews a business picked for its own website, shown by one script tag. */
export interface ReviewData {
  site: 'google' | 'facebook' | 'trustpilot' | 'other';
  author: string;
  stars: number | null;
  body: string;
  reviewedOn: string;
  url: string | null;
}

export function isReview(v: unknown): v is ReviewData {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    ['google', 'facebook', 'trustpilot', 'other'].includes(String(r.site)) &&
    typeof r.author === 'string' &&
    r.author.length <= 200 &&
    (r.stars === null ||
      (Number.isInteger(r.stars) && Number(r.stars) >= 1 && Number(r.stars) <= 5)) && // prettier-ignore
    typeof r.body === 'string' &&
    r.body.length <= 1000 &&
    /^\d{4}-\d{2}-\d{2}$/.test(String(r.reviewedOn)) &&
    (r.url === null || (typeof r.url === 'string' && r.url.startsWith('https://')))
  );
}

// Every text goes in with textContent, inside a closed-off part of the page, so neither the
// website's styles nor a review's words can break the other.
const SCRIPT = String.raw`(function () {
  var R = __REVIEWS__;
  var me = document.currentScript;
  if (!me || !R.length) return;
  var SITES = { google: 'Google', facebook: 'Facebook', trustpilot: 'Trustpilot' };
  function el(tag, text, attrs) {
    var e = document.createElement(tag);
    if (text) e.textContent = text;
    for (var k in attrs || {}) e.setAttribute(k, attrs[k]);
    return e;
  }
  var host = el('div', '', { 'data-sam-reviews': '' });
  var root = host.attachShadow({ mode: 'open' });
  root.append(el('style', ':host{display:block;font:inherit;color:inherit}ul{list-style:none;margin:0;padding:0;display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}li{border:1px solid #8884;border-radius:14px;padding:16px}p{margin:0 0 8px;white-space:pre-line}.s{letter-spacing:2px}.a{margin:0;font-size:.9em}a{color:inherit}'));
  var list = el('ul', '', { 'aria-label': 'Reviews' });
  R.forEach(function (r) {
    var li = el('li');
    if (r.stars) li.append(el('p', '★★★★★'.slice(0, r.stars) + '☆☆☆☆☆'.slice(r.stars), { 'class': 's', role: 'img', 'aria-label': r.stars + ' of 5 stars' }));
    if (r.body) li.append(el('p', r.body));
    var by = el('p', r.author + ', ' + new Date(r.reviewedOn + 'T12:00:00').toLocaleDateString(document.documentElement.lang || undefined, { month: 'long', year: 'numeric' }), { 'class': 'a' });
    var where = SITES[r.site];
    if (r.url) by.append(' · ', el('a', where ? 'on ' + where : 'read it there', { href: r.url, target: '_blank', rel: 'noopener nofollow' }));
    else if (where) by.append(' · on ' + where);
    li.append(by);
    list.append(li);
  });
  root.append(list);
  me.after(host);
})();
`;

export const reviewScript = (reviews: ReviewData[]): string =>
  // "<" is escaped so a review can never close the script tag.
  SCRIPT.replace('__REVIEWS__', () => JSON.stringify(reviews).replace(/</g, '\\u003c'));
