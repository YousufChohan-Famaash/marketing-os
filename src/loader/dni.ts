/**
 * Dynamic number insertion (t102224): the host site's phone numbers switch to
 * the number assigned to the visitor's source, so every call says which
 * channel sent it. Runs in the loader, on the host page, before the widget.
 *
 * Three parts, each on its own:
 *   1. classify the visit (ads params, UTMs, referrer) → a source key;
 *   2. remember it in a first-party cookie (latest non-direct visit wins,
 *      30 days by default) so later pages and return visits keep the number;
 *   3. swap every tagged number (`data-dni="phone"`, `data-dni="scan"`, and
 *      any `tel:` link to the main number) to the source's number, keeping
 *      the site's own formatting. Structured data is never touched.
 *
 * The number map comes from the firm's /config (`dni` block) and is cached so
 * the second page swaps at once. Anything missing or failing leaves the main
 * number: a broken number is never acceptable.
 */

export interface DniConfig {
  /** false: change nothing on the page (dni-switch guide §2). The site's own markup is the right number then. */
  enabled?: boolean;
  /** Why it's off: true = the firm switched the changer off; false = no tagged numbers yet. Either way, no swap. */
  switched_off?: boolean;
  /** The number to swap to when the visitor's source has none of its own. By day the number the site prints; inside
   *  the after-hours window the after-hours number. */
  default?: string | null;
  /** The number the page prints, sent at every hour (Ali, Oct 30): what tagged numbers and untagged tel: links are
   *  matched against. Absent on an older backend, where `default` by day is the same thing. */
  site_number?: string | null;
  /** source key → number. A missing key keeps the default. */
  sources?: Record<string, string | null | undefined> | null;
  /** "last_non_direct" (default): the latest non-direct visit wins. "first": the first visit wins for the cookie's life. */
  attribution?: 'first' | 'last_non_direct' | null;
  ttl_days?: number | null;
  /** Run the swap and draw no chat launcher. */
  dni_only?: boolean;
  /** True inside the firm's after-hours window (after-hours-number guide §2): `default` is then the after-hours
   *  number and every visitor sees it, whatever their source. Decided per request, so a page re-reads the map when
   *  the visitor comes back to it (the loader's refresh). */
  after_hours?: boolean;
}

/** The source keys the classifier produces. Ali maps each tracking number's lead_source to one of these. */
export const DNI_SOURCE_KEYS = [
  'google_paid', 'google_ads', 'bing_ads', 'facebook_ads', 'chatgpt_ads', 'lsa', 'gbp', 'email', 'ai_search', 'google_organic', 'organic_search', 'social', 'directory', 'referral', 'other',
] as const;
export type DniSource = (typeof DNI_SOURCE_KEYS)[number] | 'direct';

const COOKIE = 'fl_src';
const COOKIE_AT = 'fl_src_at';
const TEST_PARAM = 'fl_test';
const WAIT_CLASS = 'dni-wait';
/**
 * The number swap is live everywhere (Faisal cleared it, Oct 27). It was held on prod from Oct 15 until he had
 * tested it with the client. Each firm's own switch (`dni.enabled`, dni-switch guide) alone decides now. Set this
 * back to false to hold the swap on every site again; while held, a snippet that names the dev or staging API
 * (`data-api-base`) still swaps so those can be tested.
 */
const SWAP_ON = true;
/** While SWAP_ON is false, a site whose snippet explicitly points at the dev or staging API still swaps. */
const TEST_APIS = /^(api\.catafleet\.com|api\.stage\.catafleet\.com)$/i;
/** The swap runs for this page: lifted everywhere, or this snippet named the dev or staging API. */
export function swapAllowed(explicitApiBase: string | null | undefined): boolean {
  if (SWAP_ON) return true;
  if (!explicitApiBase) return false;
  try { return TEST_APIS.test(new URL(explicitApiBase).hostname); } catch { return false; }
}
/**
 * Search engine and SEO crawlers see the page as printed: no swap, so the number they index matches the page's own
 * markup and its structured data (Vijay, Dec 15). Without this a crawler counts as a direct visitor and indexes the
 * direct-visit number (or the after-hours number at night). Named crawlers only: a phone brand like CUBOT must not
 * match, so there is no bare "bot".
 */
const CRAWLER_UA = /(googlebot|google-inspectiontool|googleother|adsbot-google|mediapartners-google|storebot-google|apis-google|feedfetcher-google|bingbot|bingpreview|msnbot|adidxbot|duckduckbot|slurp|baiduspider|yandex(bot|images|mobilebot)|applebot|facebookexternalhit|twitterbot|linkedinbot|ahrefsbot|semrushbot|mj12bot|dotbot|petalbot|bytespider|gptbot|oai-searchbot|chatgpt-user|perplexitybot|claudebot|claude-searchbot|ccbot|amazonbot|screaming frog|chrome-lighthouse|crawler|spider)/i;
export function isCrawler(ua: string | null | undefined): boolean {
  return !!ua && CRAWLER_UA.test(ua);
}
const DONE_ATTR = 'data-dni-done';
const CACHE_PREFIX = 'famaash_dni_';
const CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_TTL_DAYS = 30;

const PAID = /^(cpc|ppc|paid|paid_social|paidsocial|display|retarget(ing)?|sem)$/i;
const SEARCH_HOSTS = /(^|\.)(bing\.com|yahoo\.[a-z.]+|duckduckgo\.com|ecosia\.org|search\.brave\.com|ask\.com|aol\.com)$/i;
const GOOGLE_HOSTS = /(^|\.)google\.[a-z]{2,3}(\.[a-z]{2})?$/i;
const SOCIAL_HOSTS = /(^|\.)(facebook\.com|fb\.com|instagram\.com|t\.co|x\.com|twitter\.com|linkedin\.com|tiktok\.com|youtube\.com|youtu\.be|reddit\.com|nextdoor\.com|threads\.net)$/i;
const DIRECTORY_HOSTS = /(^|\.)(avvo\.com|justia\.com|findlaw\.com|yelp\.com|superlawyers\.com|lawyers\.com|martindale\.com|nolo\.com|bbb\.org|lawinfo\.com|hg\.org)$/i;
const DIRECTORY_SOURCES = /^(avvo|justia|findlaw|yelp|superlawyers|lawyers|martindale|nolo|bbb)$/i;
// A free AI answer (ai-search guide §5): by tag when the visit carries one, else by the referrer's host (or a subdomain
// of it). Never a bare "meta" (that's Facebook) or "you"; the engine itself is one bucket, "ai_search".
const AI_HOSTS = /(^|\.)(chatgpt\.com|chat\.openai\.com|perplexity\.ai|copilot\.microsoft\.com|gemini\.google\.com|claude\.ai|meta\.ai|grok\.com|chat\.deepseek\.com|chat\.mistral\.ai|you\.com)$/i;
const AI_TAGS = /^(chatgpt\.com|chat\.openai\.com|perplexity\.ai|copilot\.microsoft\.com|gemini\.google\.com|claude\.ai|meta\.ai|grok\.com|chat\.deepseek\.com|chat\.mistral\.ai|you\.com|chatgpt|openai|perplexity|copilot|gemini|claude|meta_ai|grok|deepseek|mistral)$/i;

// An Android app that opened the page sends itself as the referrer, android-app://<package>/ (Chrome's custom tabs and
// app webviews do this). Without these, a visit from the Google app's search or Discover read as a plain referral and
// kept the site number on the phone (Faisal, Nov 30). Each app counts as its website does above: the Google app and
// Maps as Google, Gemini and the other AI apps as AI search, the social apps as social; Gmail is an email.
const APP_SOURCES: ReadonlyArray<readonly [RegExp, DniSource]> = [
  [/^(com\.google\.android\.apps\.bard|com\.openai\.chatgpt|ai\.perplexity\.app\.android|com\.anthropic\.claude|com\.microsoft\.copilot)$/, 'ai_search'],
  [/^com\.google\.android\.gm$/, 'email'],
  [/^com\.google\.android\.(googlequicksearchbox|apps\.searchlite|apps\.maps)$/, 'google_organic'],
  [/^com\.microsoft\.bing$/, 'organic_search'],
  [/^(com\.facebook\.(katana|lite|orca)|com\.instagram\.android|com\.twitter\.android|com\.linkedin\.android|com\.zhiliaoapp\.musically|com\.reddit\.frontpage|com\.google\.android\.youtube)$/, 'social'],
];

const digitsOf = (s: string | null | undefined): string => (s ?? '').replace(/\D/g, '');
/** The last ten digits: the national number, without a country code. */
const national = (s: string | null | undefined): string => digitsOf(s).slice(-10);

function hostOf(url: string): string {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}
/** The Android app's package when an app opened the page ("android-app://com.google.android.gm/"), else ''. */
function appOf(url: string): string {
  try { const u = new URL(url); return u.protocol === 'android-app:' ? u.hostname.toLowerCase() : ''; } catch { return ''; }
}
/** The referrer is the site itself (internal navigation), with or without www. */
function sameSite(refHost: string, host: string): boolean {
  const strip = (h: string) => h.replace(/^www\./, '');
  return !!refHost && strip(refHost) === strip(host);
}

/** Where this visit came from. Checked in order; the first match wins. */
export function classifyVisit(loc: { search: string; hostname: string }, referrer: string): DniSource {
  const q = new URLSearchParams(loc.search);
  const src = (q.get('utm_source') ?? '').trim().toLowerCase();
  const med = (q.get('utm_medium') ?? '').trim().toLowerCase();
  const paid = PAID.test(med);
  // A paid Google visit is "google_paid", the ticket's word (ticket-rules guide §0); the backend files it under
  // google_ads on the lead, and the number map's key for it is google_ads too (see the lookup in initDni).
  if (q.has('gclid') || q.has('gbraid') || q.has('wbraid') || q.has('gad_source')) return 'google_paid';
  if (/^(google|adwords|googleads)$/.test(src) && paid) return 'google_paid';
  if (q.has('msclkid') || (/^(bing|microsoft|msn)$/.test(src) && paid)) return 'bing_ads';
  if (/^(facebook|instagram|meta|fb|ig)$/.test(src) && paid) return 'facebook_ads';
  // A ChatGPT ad click (ai-search guide §2.1), before the free AI-answer rule, or every ad click would count as free
  // traffic. ChatGPT Ads adds `oppref` to every click; the advertiser's own tag is utm_source=chatgpt_ads.
  if (src === 'chatgpt_ads' || (/^(chatgpt\.com|chatgpt|openai)$/.test(src) && paid) || q.has('oppref')) return 'chatgpt_ads';
  // Google shows the LSA number inside the ad itself; a site visit is LSA only when the link from the LSA profile is
  // tagged (Ali, Nov 3).
  if (/^(lsa|google_lsa|localservices|local_services)$/.test(src)) return 'lsa';
  if (/^(gbp|google_business|google_my_business|gmb|googlemybusiness)$/.test(src)) return 'gbp';
  if (/^(email|sms|text|newsletter)$/.test(med)) return 'email';
  if (src) {
    // A tag decides when there is one (guide §2.2): utm_source=newsletter from chatgpt.com is not AI search.
    if (AI_TAGS.test(src)) return 'ai_search';
    if (/^(google)$/.test(src) && /^(organic)$/.test(med)) return 'google_organic';
    if (DIRECTORY_SOURCES.test(src)) return 'directory';
    if (/^(facebook|instagram|meta|fb|ig|twitter|x|linkedin|tiktok|youtube)$/.test(src)) return 'social';
    if (paid) return 'other';
    return 'other';
  }
  const app = appOf(referrer);
  if (app) return APP_SOURCES.find(([re]) => re.test(app))?.[1] ?? 'referral';
  const ref = hostOf(referrer);
  if (!ref || sameSite(ref, loc.hostname)) return 'direct';
  if (AI_HOSTS.test(ref)) return 'ai_search'; // before the Google host rule: gemini.google.com is AI search (guide §2.3)
  if (GOOGLE_HOSTS.test(ref)) return 'google_organic';
  if (SEARCH_HOSTS.test(ref)) return 'organic_search';
  if (SOCIAL_HOSTS.test(ref)) return 'social';
  if (DIRECTORY_HOSTS.test(ref)) return 'directory';
  return 'referral';
}

// ── the memory ──
function readCookie(name: string): string | null {
  try {
    const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return m ? decodeURIComponent(m[1]) : null;
  } catch { return null; }
}
function writeCookie(name: string, value: string, days: number): void {
  try {
    const secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${Math.round(days * 86400)}; SameSite=Lax${secure}`;
  } catch { /* cookies blocked */ }
}
function session(name: string, value?: string | null): string | null {
  try {
    if (value === undefined) return sessionStorage.getItem(name);
    if (value === null) sessionStorage.removeItem(name); else sessionStorage.setItem(name, value);
    return value;
  } catch { return null; }
}
export function readStoredSource(): { source: DniSource; at: number } | null {
  const v = (readCookie(COOKIE) ?? session(COOKIE)) as DniSource | null;
  if (!v || v === 'direct') return null;
  const at = Number(readCookie(COOKIE_AT) ?? session(COOKIE_AT) ?? 0);
  return { source: v, at: Number.isFinite(at) ? at : 0 };
}
function remember(source: DniSource, attribution: 'first' | 'last_non_direct', ttlDays: number): DniSource {
  const stored = readStoredSource();
  if (source === 'direct') return stored?.source ?? 'direct';
  if (attribution === 'first' && stored) return stored.source;
  writeCookie(COOKIE, source, ttlDays);
  writeCookie(COOKIE_AT, String(Date.now()), ttlDays);
  session(COOKIE, source); session(COOKIE_AT, String(Date.now()));
  return source;
}

// ── the swap ──
/** What this page load changed, newest last: a config that switches the changer off puts each one back, so the
 *  page shows exactly what the site printed (dni-switch guide §2). Only our own changes are undone. */
const undoLog: (() => void)[] = [];
function undoSwap(): void {
  while (undoLog.length) { try { undoLog.pop()?.(); } catch { /* the node is gone */ } }
}
/** Rewrite one phone string: the national digits of the old number become the new ones, in the same shape.
 *  "(973) 400-5519" → "(973) 555-0142", "+1 973 400 5519" → "+1 973 555 0142". */
export function rewriteNumber(text: string, oldNational: string, newNational: string): string {
  if (!oldNational || !newNational || oldNational.length !== 10 || newNational.length !== 10) return text;
  return text.replace(/\+?[\d(][\d\s().\- ‑‒–]{7,}\d/g, (m) => {
    const d = digitsOf(m);
    if (!d.endsWith(oldNational) || d.length > 11) return m;
    let i = d.length; // digits remaining, counted from the end
    return m.replace(/\d/g, (ch) => { i -= 1; return i < 10 ? newNational[9 - i] : ch; });
  });
}
function rewriteTel(href: string, oldNational: string, newNational: string): string {
  const d = digitsOf(href);
  if (!d.endsWith(oldNational)) return href;
  return href.replace(/\d[\d\s().\-]*\d/, (m) => rewriteNumber(m, oldNational, newNational));
}
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT']);
function swapTextNodes(root: Node, oldN: string, newN: string): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement && (SKIP.has(n.parentElement.tagName) || n.parentElement.closest('script,style,[type="application/ld+json"]')) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  for (const t of nodes) {
    const v = t.nodeValue ?? '';
    if (!/\d{3}/.test(v)) continue;
    const next = rewriteNumber(v, oldN, newN);
    if (next !== v) { t.nodeValue = next; undoLog.push(() => { if (t.nodeValue === next) t.nodeValue = v; }); }
  }
}
function swapLinks(root: ParentNode, oldN: string, newN: string, only?: (a: HTMLAnchorElement) => boolean): void {
  const links = root.querySelectorAll<HTMLAnchorElement>('a[href^="tel:" i]');
  links.forEach((a) => {
    if (only && !only(a)) return;
    const href = a.getAttribute('href') ?? '';
    const next = rewriteTel(href, oldN, newN);
    if (next !== href) { a.setAttribute('href', next); undoLog.push(() => { if (a.getAttribute('href') === next) a.setAttribute('href', href); }); }
  });
  if (root instanceof HTMLAnchorElement) {
    const href = root.getAttribute('href') ?? '';
    if (/^tel:/i.test(href)) {
      const next = rewriteTel(href, oldN, newN);
      if (next !== href) { root.setAttribute('href', next); undoLog.push(() => { if (root.getAttribute('href') === next) root.setAttribute('href', href); }); }
    }
  }
}
/** The number a tagged element holds: the configured main number when it's there, else the first
 *  ten-digit number in it. A tag is the firm's word that this is their phone, so a main number set
 *  wrong on the Law App (it happened twice on day one) must not stop the swap. */
function heldNumber(el: HTMLElement, mainN: string): string | null {
  const text = `${Array.from(el.querySelectorAll<HTMLAnchorElement>('a[href^="tel:" i]')).map((a) => a.getAttribute('href')).join(' ')} ${el instanceof HTMLAnchorElement ? el.getAttribute('href') ?? '' : ''} ${el.textContent ?? ''}`;
  const d = digitsOf(text);
  if (mainN && d.includes(mainN)) return mainN;
  const m = text.match(/\+?[\d(][\d\s().\- ‑‒–]{7,}\d/);
  const first = national(m ? m[0] : '');
  return first.length === 10 ? first : null;
}
function applySwap(root: ParentNode, mainN: string, newN: string): number {
  let n = 0;
  const tagged = root.querySelectorAll<HTMLElement>('[data-dni="phone"], [data-dni="scan"]');
  const list: HTMLElement[] = Array.from(tagged);
  if (root instanceof HTMLElement && (root.getAttribute('data-dni') === 'phone' || root.getAttribute('data-dni') === 'scan')) list.unshift(root);
  for (const el of list) {
    if (el.getAttribute(DONE_ATTR) === newN) continue;
    const oldN = heldNumber(el, mainN);
    undoLog.push(() => el.removeAttribute(DONE_ATTR));
    if (!oldN || oldN === newN) { el.setAttribute(DONE_ATTR, newN); continue; }
    swapLinks(el, oldN, newN);
    swapTextNodes(el, oldN, newN);
    el.setAttribute(DONE_ATTR, newN);
    n += 1;
  }
  // The safety net: a tel: link to the main number that nobody tagged. Links only, never text. After hours on a
  // first visit the main number isn't known, and the tagged elements are all that swap.
  if (mainN) swapLinks(root, mainN, newN, (a) => !a.closest('[data-dni]') && !a.closest('[itemprop="telephone"]'));
  return n;
}
function reveal(): void {
  try { document.documentElement.classList.remove(WAIT_CLASS); } catch { /* fine */ }
}

// ── the cache ──
function readCache(firmId: string): { cfg: DniConfig; fresh: boolean } | null {
  try {
    const raw = localStorage.getItem(CACHE_PREFIX + firmId);
    if (!raw) return null;
    const { cfg, at } = JSON.parse(raw) as { cfg: DniConfig; at: number };
    return { cfg, fresh: Date.now() - at < CACHE_TTL_MS }; // stale is still better than a wait; refreshed by /config
  } catch { return null; }
}
// The number the site prints: `site_number` when the config carries it (every hour, since Oct 30), else by day
// `default`. It is kept for an older backend's night map, where `default` is the after-hours number and nothing
// else in the block names the printed one: the last daytime map then tells the untagged tel: links apart.
const SITE_PREFIX = 'famaash_dni_site_';
function printedNumber(cfg: DniConfig): string | null {
  return cfg.site_number || (!cfg.after_hours ? cfg.default ?? null : null);
}
function rememberSite(firmId: string, cfg: DniConfig | null): void {
  try { const n = cfg ? printedNumber(cfg) : null; if (n) localStorage.setItem(SITE_PREFIX + firmId, n); } catch { /* storage blocked */ }
}
function siteNumber(firmId: string, cfg: DniConfig): string | null {
  const own = printedNumber(cfg);
  if (own) return own;
  try { return localStorage.getItem(SITE_PREFIX + firmId); } catch { return null; }
}
function writeCache(firmId: string, cfg: DniConfig | null): void {
  try {
    if (cfg) localStorage.setItem(CACHE_PREFIX + firmId, JSON.stringify({ cfg, at: Date.now() }));
    else localStorage.removeItem(CACHE_PREFIX + firmId);
  } catch { /* storage blocked */ }
}

export interface Dni {
  /** The visit's source after the memory rule: what the lead carries. */
  source: DniSource;
  /** The source of this page load alone, before the cookie. */
  visit: DniSource;
  /** Apply (or re-apply) the firm's number map. null = no config: show the main number. */
  apply(cfg: DniConfig | null | undefined): void;
  /** The number the changer put on the page, or null when it changed nothing (off, or the main number). */
  number(): string | null;
}

/**
 * Classify, remember, and swap as soon as a number map is known: from the
 * cache now, from /config when it lands. Exposed as `window.FamaashDNI`.
 */
export function initDni(firmId: string, explicitApiBase?: string | null): Dni {
  // A crawler gets the printed page: the swap stays off for it, the same as a firm with the changer switched off.
  const swapOn = swapAllowed(explicitApiBase) && !isCrawler(typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const params = new URLSearchParams(location.search);
  const test = params.get(TEST_PARAM);
  const visit = classifyVisit(location, document.referrer);
  const cached = readCache(firmId);
  let cfg: DniConfig | null = cached?.cfg ?? null;
  const attribution = cfg?.attribution === 'first' ? 'first' : 'last_non_direct';
  const ttl = cfg?.ttl_days && cfg.ttl_days > 0 ? cfg.ttl_days : DEFAULT_TTL_DAYS;
  // A test link forces a source for this page only; it is never remembered.
  const source: DniSource = test && (DNI_SOURCE_KEYS as readonly string[]).includes(test) ? (test as DniSource) : remember(visit, attribution, ttl);
  let applied = false;
  let observer: MutationObserver | null = null;
  let current: string | null = null;
  // The numbers the swap works with right now. The watcher reads them each time, so a map that changes on an open
  // page (the after-hours window opening at 6 PM, read on the next focus) reaches numbers added later too.
  let mainN = '';
  let newN = '';

  /** Nothing to swap to: change nothing on the page. A swap this page made (from the cached map, or before the map
   *  changed) is put back, and the watcher stops (dni-switch guide §2). The default number is never written in:
   *  what the site prints is the right number. */
  const stop = () => {
    observer?.disconnect(); observer = null;
    undoSwap();
    current = null;
    reveal();
  };
  const swap = () => { try { applySwap(document, mainN, newN); } catch { /* never break the page */ } };
  /** Swap to `next` (ten digits, `target` as the config spelled it), from `main` where the page prints it. */
  const start = (target: string, main: string, next: string) => {
    // A different number from the one this page already put in: the earlier swap is put back first, so every tagged
    // element holds the printed number again and the change is one clean rewrite.
    if (observer && next !== newN) undoSwap();
    mainN = main; newN = next; current = target;
    const go = () => { swap(); reveal(); };
    if (document.body) go(); else document.addEventListener('DOMContentLoaded', go, { once: true });
    if (!observer && typeof MutationObserver !== 'undefined') {
      // Numbers added later (a mobile menu, a tab, an interaction) get swapped too.
      let pending = false;
      observer = new MutationObserver(() => {
        if (pending) return;
        pending = true;
        setTimeout(() => { pending = false; swap(); }, 50);
      });
      const watch = () => observer?.observe(document.body, { childList: true, subtree: true });
      if (document.body) watch(); else document.addEventListener('DOMContentLoaded', watch, { once: true });
    }
  };

  const run = () => {
    // Off (the firm's switch, or nothing to swap to): change nothing on the page.
    if (!swapOn || !cfg || cfg.enabled === false || !cfg.default) { stop(); return; }
    if (cfg.after_hours) {
      // After hours (after-hours-number guide §2; Faisal, 12 Nov): `default` is the after-hours number, for a direct
      // visitor and for a source with no number of its own (Facebook, GBP, a directory, another site). A source
      // with a number keeps it, the same as by day. The printed number is `site_number`; each tagged element gives
      // up its own anyway (heldNumber), and the untagged tel: links to the printed number swap through the safety net.
      const site = national(siteNumber(firmId, cfg));
      const own = cfg.sources?.[source]
        ?? ((source === 'google_organic' || source === 'organic_search') ? cfg.sources?.organic : undefined)
        ?? (source === 'google_paid' ? cfg.sources?.google_ads : undefined);
      const target = own || cfg.default;
      const next = national(target);
      if (!next || next === site) { stop(); return; }
      start(target, site, next);
      return;
    }
    const main = national(siteNumber(firmId, cfg) ?? cfg.default);
    // A number set to "organic" on the Law App answers both search keys (Ali, Oct 14). A paid Google visit's number,
    // when the firm swaps for it, sits under the map's google_ads key.
    const target = cfg.sources?.[source]
      ?? ((source === 'google_organic' || source === 'organic_search') ? cfg.sources?.organic : undefined)
      ?? (source === 'google_paid' ? cfg.sources?.google_ads : undefined);
    const next = national(target);
    // Nothing to swap to for this source: the page as printed (an earlier swap from the cache is put back).
    if (!target || !next || next === main) { stop(); return; }
    start(target, main, next);
  };

  const api: Dni = {
    source, visit,
    apply(next) {
      applied = true;
      cfg = next && typeof next === 'object' ? next : null;
      writeCache(firmId, cfg);
      rememberSite(firmId, cfg);
      run();
    },
    number: () => current,
  };
  // The cached map swaps now; a page with no cache shows the main number until /config lands or 1.5 s passes. An
  // after-hours map older than the cache's ten minutes may be from the wrong side of 8 AM, so that one waits for
  // /config rather than flash the night number. With the swap off, the numbers the early snippet hid show at once.
  if (!swapOn) reveal();
  else if (cfg && (!cfg.after_hours || cached?.fresh)) run();
  setTimeout(() => { if (!applied) reveal(); }, 1500);
  try { (window as unknown as { FamaashDNI: Dni }).FamaashDNI = api; } catch { /* fine */ }
  return api;
}

/** The ad click ids worth carrying onto a lead, from the landing URL. */
export function clickIds(search: string): { gclid?: string; msclkid?: string; fbclid?: string; oppref?: string } {
  const q = new URLSearchParams(search);
  const out: { gclid?: string; msclkid?: string; fbclid?: string; oppref?: string } = {};
  const g = q.get('gclid') || q.get('gbraid') || q.get('wbraid'); if (g) out.gclid = g;
  const m = q.get('msclkid'); if (m) out.msclkid = m;
  const f = q.get('fbclid'); if (f) out.fbclid = f;
  const o = q.get('oppref'); if (o) out.oppref = o; // ChatGPT Ads' click reference (ai-search guide §4.2)
  return out;
}
