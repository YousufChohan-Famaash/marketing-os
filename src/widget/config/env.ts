/**
 * Runtime configuration for the widget transport.
 *
 * The widget talks to the live backend: REST boot/token + a LiveKit room data
 * channel. The only knob is the REST base URL, resolved from (first match):
 *   1. URL query  ?api_base=<url>
 *   2. Build-time env  VITE_WIDGET_API_BASE
 *   3. default (prod API host)
 */

const DEFAULT_API_BASE = 'https://api.catafleet.com/api/v1/widget';

function queryParam(name: string): string | null {
  if (typeof window === 'undefined') return null;
  return new URLSearchParams(window.location.search).get(name);
}

/** REST base URL for the backend, normalized without a trailing slash. */
export function getApiBase(): string {
  const fromQuery = queryParam('api_base');
  const base = fromQuery ?? import.meta.env.VITE_WIDGET_API_BASE ?? DEFAULT_API_BASE;
  return base.replace(/\/+$/, '');
}

/**
 * Free Consultation hand-off context. When the consultation wizard opens the
 * chat, the loader forwards the visitor's Q1–Q3 answers as a `ctx` query param;
 * we read them here and pass them to POST /token so the agent's opener picks up
 * where the wizard left off (see free-consultation-guide.md §4c).
 */
export interface ConsultationContext {
  case_type_id?: string;
  practice_area?: string;
  accident_type_label?: string;
  injury_severity?: string;
  incident_timing?: string;
}

export function getConsultationContext(): ConsultationContext | null {
  const raw = queryParam('ctx');
  if (!raw) return null;
  try {
    const p = JSON.parse(decodeURIComponent(raw)) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const ctx: ConsultationContext = {
      case_type_id: str(p.caseTypeId ?? p.case_type_id),
      practice_area: str(p.accidentType ?? p.practice_area),
      accident_type_label: str(p.accidentType ?? p.accident_type_label),
      injury_severity: str(p.injurySeverity ?? p.injury_severity),
      incident_timing: str(p.incidentTiming ?? p.incident_timing),
    };
    return Object.values(ctx).some(Boolean) ? ctx : null;
  } catch {
    return null;
  }
}

/**
 * The UI language the Free Consultation wizard was in when it handed off to chat
 * (carried in the same `ctx` blob as `language`). Applied to the widget before
 * the hand-off POST /token so the agent replies in that language, matching the
 * site the visitor was already reading.
 *
 * Kept separate from ConsultationContext on purpose: language must NOT feed
 * consultationKey(), or switching language would fork a new chat.
 */
export function getHandoffLanguage(): string | null {
  const raw = queryParam('ctx');
  if (!raw) return null;
  try {
    const p = JSON.parse(decodeURIComponent(raw)) as Record<string, unknown>;
    const lang = typeof p.language === 'string' ? p.language.slice(0, 2).toLowerCase() : '';
    return /^[a-z]{2}$/.test(lang) ? lang : null;
  } catch {
    return null;
  }
}

/**
 * The widget's UI (chrome) locale — same signal the Free Consultation wizard
 * uses, adapted for the iframe: a hand-off carries it in `ctx.language`; for a
 * direct visitor the loader reads the host page's `data-lang` / `<html lang>`
 * and forwards it as `?ui_lang=`. Defaults to English. NOT the agent's language.
 */
export function resolveUiLocale(): 'en' | 'es' {
  const raw = getHandoffLanguage() ?? queryParam('ui_lang') ?? '';
  return /^es/i.test(raw.trim()) ? 'es' : 'en';
}

/**
 * Marketing attribution forwarded by the loader from the HOST page (the iframe's
 * own URL can't see the host's UTM/referrer). The loader packs it into an `attr`
 * query param; we read it here and send it on POST /token so the backend can
 * attribute the chat lead to a source/campaign (chat-analytics-frontend-guide).
 */
export interface Attribution {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  /** The ad's details and ChatGPT Ads' click reference (ai-search guide §4.2). */
  utm_content?: string;
  utm_term?: string;
  oppref?: string;
  referrer?: string;
  landing_path?: string;
  /** GA4 client id read from the host page's `_ga` cookie by the loader. Sent
   *  with every lead-creating request so the backend can fire `retainer_signed`
   *  to GA4 later against the same browser (Measurement Protocol). */
  ga_client_id?: string;
  /** The number changer's source for this visitor (t102224): google_ads,
   *  google_organic, facebook_ads, gbp, … Absent for a direct visit. */
  fl_src?: string;
  /** Ad click ids from the landing URL. */
  gclid?: string;
  msclkid?: string;
}

export function getAttribution(): Attribution | null {
  const raw = queryParam('attr');
  if (!raw) return null;
  try {
    const p = JSON.parse(decodeURIComponent(raw)) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    const a: Attribution = {
      utm_source: str(p.utm_source),
      utm_medium: str(p.utm_medium),
      utm_campaign: str(p.utm_campaign),
      utm_content: str(p.utm_content),
      utm_term: str(p.utm_term),
      oppref: str(p.oppref),
      referrer: str(p.referrer),
      landing_path: str(p.landing_path),
      ga_client_id: str(p.ga_client_id),
      fl_src: str(p.fl_src),
      gclid: str(p.gclid),
      msclkid: str(p.msclkid),
    };
    return Object.values(a).some(Boolean) ? a : null;
  } catch {
    return null;
  }
}

/**
 * Durable first-party visitor id, minted + persisted by the LOADER on the host
 * page and passed into the iframe as `?vid=`. Sent on every POST /token so the
 * server can create-or-resume the visitor's chat — this survives Safari/iOS
 * third-party-iframe storage partitioning that breaks the iframe's own resume
 * (whatsapp/phantom-chats guide §2). A plain scalar, so no JSON decode.
 */
export function getVisitorId(): string | null {
  const v = queryParam('vid');
  return v && v.trim() ? v : null;
}

/**
 * The host page the visitor is on, passed in by the loader as `?page=` (the
 * sandboxed iframe can't read the host's URL). Sent as `consent.pageUrl` with
 * every consent answer, so the record shows where it was given
 * (consent-no-page-demo-frontend-guide.md §2). Never the iframe's own URL.
 */
export function getHostPageUrl(): string | undefined {
  const v = queryParam('page');
  return v && v.trim() ? v.slice(0, 2048) : undefined;
}

/**
 * Whether to persist the conversation id + resume on reopen. ON by default so a
 * visitor who closes the tab and returns continues the same chat (session-
 * persistence guide). Force a fresh conversation for testing with `?persist=0`
 * or `VITE_WIDGET_PERSIST=0`.
 */
export function isPersistenceEnabled(): boolean {
  const fromQuery = queryParam('persist');
  if (fromQuery === '0' || fromQuery === 'false') return false;
  if (fromQuery === '1' || fromQuery === 'true') return true;
  const env = import.meta.env.VITE_WIDGET_PERSIST;
  if (env === '0' || env === 'false') return false;
  return true;
}

/**
 * Whether to coordinate multiple tabs of the SAME conversation so only one holds
 * the LiveKit connection (leader) while the rest mirror it over a
 * BroadcastChannel (followers). Without this, every open tab opens its own
 * connection, LiveKit evicts the duplicate identity, and the backend re-persists
 * inbound messages so a reload shows each one two or three times.
 *
 * Only meaningful when persistence is on (otherwise each tab already has a unique
 * conversation id, so there's nothing to share). Requires BroadcastChannel + the
 * Web Locks API; falls back to per-tab connections where either is unavailable.
 * Force off for debugging with `?multitab=0`.
 */
export function isMultiTabSyncEnabled(): boolean {
  if (!isPersistenceEnabled()) return false;
  const q = queryParam('multitab');
  if (q === '0' || q === 'false') return false;
  if (typeof BroadcastChannel === 'undefined') return false;
  if (typeof navigator === 'undefined') return false;
  const locks = (navigator as Navigator & { locks?: { request?: unknown } }).locks;
  if (!locks || typeof locks.request !== 'function') return false;
  return true;
}
