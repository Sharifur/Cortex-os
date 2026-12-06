import { BadGatewayException, BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import type IORedis from 'ioredis';
import * as cheerio from 'cheerio';
import { createHash } from 'crypto';

/** Serve a cached snapshot for this long, then revalidate in the background. */
export const PRICING_FRESH_MS = 48 * 60 * 60 * 1000;
/** Keep the snapshot in Redis longer than the freshness window so we can serve stale. */
const PRICING_REDIS_TTL_SECONDS = 7 * 24 * 60 * 60;
const FETCH_TIMEOUT_MS = 12_000;
const SYNC_FETCH_TIMEOUT_MS = 8_000;
/** A per-page fetch sits in the visitor's reply path, so it gets a tighter budget. */
const PAGE_SYNC_FETCH_TIMEOUT_MS = 6_000;
const FETCH_MAX_BYTES = 3 * 1024 * 1024;
const MAX_EXTRACT_CHARS = 3_000;
const MAX_PROMPT_CHARS = 2_000;

const USER_AGENT = 'Mozilla/5.0 (compatible; CortexBot/1.0; +https://cortex.xgenious.com)';

/** A real quoted amount, not just the word "monthly". */
const STRONG_PRICE = /(?:[$€£]\s?\d|\b\d[\d,.]*\s?(?:usd|eur|gbp)\b)/i;
const OFFER_SIGNAL = /(?:\d{1,2}\s?%\s*off|coupon|promo(?:tion)?|discount|black\s+friday|limited[- ]time|\bdeal\b|\bsale\b|code\s+[A-Z0-9]{3,})/i;
/**
 * A concrete promotion — percent off, an uppercase promo code, or a named sale
 * event. Prices alone are not promotions, and copy about "creating coupons" or
 * "no code changes" is product detail, not a live offer.
 */
const PROMO_PERCENT = /\d{1,3}\s?%\s*(?:off|discount|save)/i;
const PROMO_CODE = /\bcode\s*[:\-]?\s*[A-Z0-9]{4,}\b/;
const PROMO_EVENT = /black\s+friday|cyber\s+monday|limited[- ]time/i;
const isPromoShaped = (text: string) =>
  PROMO_PERCENT.test(text) ||
  PROMO_CODE.test(text) ||
  // A named sale only counts when it is attached to a figure — "Black Friday
  // blog articles" is navigation, "Black Friday: 40% off" is an offer.
  (PROMO_EVENT.test(text) && /[$€£]\s?\d|\d{1,3}\s?%/.test(text));

export interface PricingSnapshot {
  text: string;
  sourceUrl: string;
  fetchedAt: string;
  contentHash: string;
  /** True when the snapshot is older than the 48h freshness window. */
  stale?: boolean;
}

export interface PricingSiteRef {
  key: string;
  pricingUrl: string | null;
}

export interface PricingStatus {
  configured: boolean;
  sourceUrl: string | null;
  fetchedAt: string | null;
  ageHours: number | null;
  stale: boolean;
  chars: number;
  preview: string | null;
}

/**
 * Fetches a site's public pricing page, extracts plans/prices/offers, and caches
 * the result in Redis for 48 hours. Pricing moves with promotions, so this is
 * treated as the authoritative source over any static KB documentation.
 *
 * Freshness: fresh (<48h) → returned as-is. Stale → returned immediately and a
 * background refresh runs. Missing → fetched synchronously within an 8s budget.
 */
@Injectable()
export class LivechatPricingService {
  private readonly logger = new Logger(LivechatPricingService.name);

  constructor(@Inject('LIVECHAT_REDIS') private readonly redis: IORedis) {}

  private redisKey(siteKey: string) {
    return `livechat:pricing:v1:${siteKey}`;
  }

  /** Per-page snapshots live in their own namespace, keyed by URL hash. */
  private pageKey(url: string) {
    return `livechat:pricing:page:v1:${createHash('sha1').update(url).digest('hex').slice(0, 24)}`;
  }

  private lockKey(siteKey: string) {
    return `livechat:pricing:lock:${siteKey}`;
  }

  /**
   * Pricing for ONE page — the product page the visitor is currently on.
   *
   * The site-wide snapshot is keyed to the site, so on a multi-product catalog
   * it is often a completely different product's page: a Nexelit visitor asking
   * "Pricing" got a "we don't have that confirmed" deflection while Nexelit's
   * own page listed Regular $39 / Installation $49 / Exclusive $99. The page
   * the visitor is looking at is the authoritative source for their product.
   *
   * Cached per URL (48h fresh, stale-while-revalidate) so a page is fetched
   * once, not on every pricing turn. Never throws.
   */
  async getForPage(url: string | null | undefined): Promise<PricingSnapshot | null> {
    if (!url) return null;
    try {
      this.assertSafeUrl(url);
    } catch {
      return null;
    }
    const key = this.pageKey(url);

    const cached = await this.read(key);
    if (cached) {
      const age = Date.now() - Date.parse(cached.fetchedAt);
      if (Number.isFinite(age) && age <= PRICING_FRESH_MS) return cached;
      void this.refreshPageInBackground(url, key);
      return { ...cached, stale: true };
    }

    try {
      return await this.fetchPageAndStore(url, key, PAGE_SYNC_FETCH_TIMEOUT_MS);
    } catch (err) {
      this.logger.warn(`pricing page fetch failed for ${url}: ${(err as Error).message}`);
      return null;
    }
  }

  /** Cached, fresh or stale snapshot for the reply path. Never throws. */
  async getForSite(site: PricingSiteRef): Promise<PricingSnapshot | null> {
    if (!site.pricingUrl) return null;

    const cached = await this.read(site.key);
    if (cached) {
      const age = Date.now() - Date.parse(cached.fetchedAt);
      if (Number.isFinite(age) && age <= PRICING_FRESH_MS) return cached;
      // Stale-while-revalidate: answer from cache now, refresh in the background.
      void this.refreshInBackground(site);
      return { ...cached, stale: true };
    }

    try {
      return await this.fetchAndStore(site, SYNC_FETCH_TIMEOUT_MS);
    } catch (err) {
      this.logger.warn(`pricing cold fetch failed for ${site.key}: ${(err as Error).message}`);
      return null;
    }
  }

  /** Manual refresh from the admin UI. Throws with a useful message on failure. */
  async refresh(site: PricingSiteRef): Promise<PricingSnapshot> {
    if (!site.pricingUrl) {
      throw new BadRequestException('Set a pricing page URL for this site first');
    }
    const lock = this.lockKey(site.key);
    const acquired = await this.redis.set(lock, '1', 'EX', 60, 'NX').catch(() => null);
    if (!acquired) {
      throw new BadRequestException('A pricing refresh is already running for this site');
    }
    try {
      return await this.fetchAndStore(site, FETCH_TIMEOUT_MS);
    } finally {
      await this.redis.del(lock).catch(() => undefined);
    }
  }

  async getStatus(site: PricingSiteRef): Promise<PricingStatus> {
    const cached = await this.read(site.key);
    if (!cached) {
      return {
        configured: Boolean(site.pricingUrl),
        sourceUrl: site.pricingUrl ?? null,
        fetchedAt: null,
        ageHours: null,
        stale: true,
        chars: 0,
        preview: null,
      };
    }
    const ageMs = Date.now() - Date.parse(cached.fetchedAt);
    const ageHours = Number.isFinite(ageMs) ? Math.round((ageMs / 3_600_000) * 10) / 10 : null;
    return {
      configured: Boolean(site.pricingUrl),
      sourceUrl: cached.sourceUrl,
      fetchedAt: cached.fetchedAt,
      ageHours,
      stale: !Number.isFinite(ageMs) || ageMs > PRICING_FRESH_MS,
      chars: cached.text.length,
      preview: cached.text.slice(0, 600),
    };
  }

  async invalidate(siteKey: string): Promise<void> {
    await this.redis.del(this.redisKey(siteKey)).catch(() => undefined);
    // Product-page snapshots are keyed per URL and would otherwise keep serving
    // an old price for up to 48h. An operator's "Refresh pricing" (and a site
    // delete) must clear them too, or the manual escape hatch does nothing on
    // a product page.
    await this.clearPageCache().catch(() => undefined);
  }

  private async clearPageCache(): Promise<void> {
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', 'livechat:pricing:page:v1:*', 'COUNT', 200);
      cursor = next;
      if (keys.length) await this.redis.del(...keys);
    } while (cursor !== '0');
  }

  /** Lock-protected background refresh — no-op when another refresh is running. */
  private async refreshInBackground(site: PricingSiteRef): Promise<void> {
    const lock = this.lockKey(site.key);
    const acquired = await this.redis.set(lock, '1', 'EX', 60, 'NX').catch(() => null);
    if (!acquired) return;
    try {
      await this.fetchAndStore(site, FETCH_TIMEOUT_MS);
    } catch (err) {
      this.logger.warn(`pricing background refresh failed for ${site.key}: ${(err as Error).message}`);
    } finally {
      await this.redis.del(lock).catch(() => undefined);
    }
  }

  // ─── Fetch + extract ──────────────────────────────────────────────────────

  private async read(key: string): Promise<PricingSnapshot | null> {
    try {
      const raw = await this.redis.get(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as PricingSnapshot;
      if (!parsed?.text || !parsed?.fetchedAt) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private async write(key: string, snapshot: PricingSnapshot): Promise<void> {
    try {
      await this.redis.set(key, JSON.stringify(snapshot), 'EX', PRICING_REDIS_TTL_SECONDS);
    } catch (err) {
      this.logger.warn(`pricing cache write failed for ${key}: ${(err as Error).message}`);
    }
  }

  private async fetchAndStore(site: PricingSiteRef, timeoutMs: number): Promise<PricingSnapshot> {
    if (!site.pricingUrl) throw new BadRequestException('No pricing URL configured');
    const urls = this.parseUrls(site.pricingUrl);
    if (!urls.length) throw new BadRequestException('No pricing URL configured');

    const { snapshot, errors } = await this.crawl(urls, timeoutMs);
    await this.write(this.redisKey(site.key), snapshot);
    this.logger.log(`pricing refreshed for ${site.key}: ${snapshot.text.length} chars from ${snapshot.sourceUrl}${errors.length ? ` (warnings: ${errors.join('; ')})` : ''}`);
    return snapshot;
  }

  /** Fetch + extract one page and cache it under its URL key. */
  private async fetchPageAndStore(url: string, key: string, timeoutMs: number): Promise<PricingSnapshot> {
    const { snapshot, errors } = await this.crawl([url], timeoutMs);
    await this.write(key, snapshot);
    this.logger.log(`pricing page cached: ${snapshot.text.length} chars from ${url}${errors.length ? ` (warnings: ${errors.join('; ')})` : ''}`);
    return snapshot;
  }

  private async refreshPageInBackground(url: string, key: string): Promise<void> {
    const lock = `livechat:pricing:lock:page:${createHash('sha1').update(url).digest('hex').slice(0, 24)}`;
    const acquired = await this.redis.set(lock, '1', 'EX', 60, 'NX').catch(() => null);
    if (!acquired) return;
    try {
      await this.fetchPageAndStore(url, key, FETCH_TIMEOUT_MS);
    } catch (err) {
      this.logger.warn(`pricing page background refresh failed for ${url}: ${(err as Error).message}`);
    } finally {
      await this.redis.del(lock).catch(() => undefined);
    }
  }

  private async crawl(
    urls: string[],
    timeoutMs: number,
  ): Promise<{ snapshot: PricingSnapshot; errors: string[] }> {
    const deadline = Date.now() + timeoutMs;
    const texts: string[] = [];
    const errors: string[] = [];
    for (const url of urls) {
      const remaining = deadline - Date.now();
      if (remaining < 1_500) break;
      try {
        const html = await this.fetchHtml(url, Math.min(remaining, FETCH_TIMEOUT_MS));
        const extracted = this.extractPricingFacts(html, url);
        if (extracted) texts.push(extracted);
        else errors.push(`${url}: no prices or offers found`);
      } catch (err) {
        errors.push(`${url}: ${(err as Error).message}`);
      }
    }
    if (!texts.length) {
      throw new BadGatewayException(`Could not read pricing pages — ${errors.join('; ')}`);
    }

    const capped = texts.join('\n\n---\n\n').slice(0, MAX_EXTRACT_CHARS);
    const snapshot: PricingSnapshot = {
      text: capped,
      sourceUrl: urls.join(', '),
      fetchedAt: new Date().toISOString(),
      contentHash: createHash('sha256').update(capped).digest('hex').slice(0, 16),
    };
    return { snapshot, errors };
  }

  private parseUrls(raw: string): string[] {
    return raw.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean).slice(0, 3);
  }

  private async fetchHtml(url: string, timeoutMs: number): Promise<string> {
    this.assertSafeUrl(url);
    const axios = (await import('axios')).default;
    try {
      const res = await axios.get(url, {
        responseType: 'text',
        timeout: timeoutMs,
        maxContentLength: FETCH_MAX_BYTES,
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
      });
      return String(res.data ?? '');
    } catch (err: any) {
      const status = err?.response?.status;
      if (status) throw new Error(`server returned ${status}`);
      if (err?.code === 'ECONNABORTED') throw new Error('request timed out');
      throw new Error(err?.message ?? 'network error');
    }
  }

  /** Admin-only URLs, but still refuse localhost / private ranges (SSRF). */
  private assertSafeUrl(url: string): void {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new BadRequestException('Pricing URL must be a valid http(s) URL');
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      throw new BadRequestException('Pricing URL must start with http:// or https://');
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isPrivate =
      host === 'localhost' ||
      host.endsWith('.local') ||
      host === '::1' ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^0\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    if (isPrivate) throw new BadRequestException('Pricing URL cannot point to a private address');
  }

  /** Extract a compact plan/price/offer summary from a pricing page. */
  extractPricingFacts(html: string, url: string): string | null {
    const $ = cheerio.load(html);
    $('script, style, nav, footer, header, aside, noscript, svg, form').remove();

    const pageTitle = $('title').text().trim();
    const scopes = ['main', 'article', '[role="main"]', 'body'];
    const root = scopes.map((s) => $(s).first()).find((el) => el.length) ?? $('body');

    const planLines: string[] = [];
    /** Licence/plan-shaped cards; demo product-grid cards land in `otherCards`. */
    const otherCards: string[] = [];
    const offerLines: string[] = [];

    // Add a line, dropping duplicates and lines already covered by another line
    // in the same bucket. Never replace a richer line with a shorter fragment:
    // "Regular License: $59 one-time" must not degrade to "$59 one-time".
    const push = (list: string[], text: string, limit = 300) => {
      const clean = text.replace(/\s+/g, ' ').trim();
      if (clean.length < 8) return;
      if (list.some((l) => l.includes(clean) || clean.includes(l))) return;
      list.push(clean.slice(0, limit));
    };

    /** A card talking about licensing/plans rather than a demo storefront grid. */
    const PLAN_SIGNAL = /(?:licen[cs]e|bundle|\bpack\b|\bplan\b|\btier\b|subscription|membership|one[- ]time|\/\s*(?:mo|month|yr|year)\b|per\s+(?:month|year)|\b(?:monthly|yearly|annual|annually)\b)/i;

    // 1) Price cards. Modern pricing sections use a <p> for the plan name, a
    //    dedicated <span> for the price, a struck-through "was" price and a
    //    "% OFF" badge — none of which the heading-based passes below see. They
    //    used to yield a garbage snapshot, so the model quoted stale KB prices
    //    (e.g. $282 after the live price dropped to $99) and claimed there were
    //    no promotions while one was running.
    const PRICE_TOKEN = /(?:[$€£]\s?\d[\d,.]*|\b\d[\d,.]*\s?(?:usd|eur|gbp)\b)/i;
    /** A price-only piece ("$59"), not a sentence that mentions one ("Get X — from $59"). */
    const PRICE_ONLY = /^[$€£]\s?\d[\d,.]*(?:\s|$|\.\d)|\b\d[\d,.]*\s?(?:usd|eur|gbp)\b/i;
    const isStruck = (node: any): boolean => {
      const el = $(node);
      if (el.is('s, del, strike')) return true;
      return /line-through/i.test(el.attr('class') ?? '') || /line-through/i.test(el.attr('style') ?? '');
    };
    const seenCards = new Set<unknown>();
    root
      .find('a[href*="checkout"], a[href*="codecanyon"], a[href*="buy"], button')
      .each((_i, cta) => {
        // FAQ accordions and "read more" toggles are buttons too — they are not
        // purchase CTAs and their answers mention prices.
        const ctaLabel = $(cta).text().replace(/\s+/g, ' ').trim();
        const ctaHref = $(cta).attr('href') ?? '';
        if (/\?\s*$/.test(ctaLabel)) return;
        if (!/buy|purchase|checkout|codecanyon|order|cart|get|start|subscribe|choose|select|upgrade|download|enroll/i.test(`${ctaLabel} ${ctaHref}`)) return;

        // Climb from the purchase CTA to the smallest ancestor carrying a price.
        let card = $(cta).parent();
        for (let depth = 0; depth < 5 && card.length; depth++) {
          const t = card.text().replace(/\s+/g, ' ').trim();
          if (STRONG_PRICE.test(t) && t.length <= 900) break;
          card = card.parent();
        }
        if (!card.length) return;
        const node = card.get(0);
        const cardText = card.text().replace(/\s+/g, ' ').trim();
        if (!node || seenCards.has(node) || cardText.length > 900) return;
        seenCards.add(node);

        // The card's own text nodes, in document order, so the first non-struck
        // price after the struck one is the current price.
        const pieces: { text: string; struck: boolean }[] = [];
        card.find('*').each((_k, el) => {
          const own = $(el).clone().children().remove().end().text().replace(/\s+/g, ' ').trim();
          if (own) pieces.push({ text: own, struck: isStruck(el) });
        });

        let was: string | null = null;
        let now: string | null = null;
        let off: string | null = null;
        let save: string | null = null;

        // The current price is the one adjacent to the billing period
        // ("one-time", "/month"). A "SAVE $164" badge or a struck "was" price
        // also carries a figure, so taking the first price in the card quoted
        // the saving instead of the price.
        let periodIdx = -1;
        for (let k = 0; k < pieces.length; k++) {
          if (/^(?:one[- ]time|\/\s*(?:mo|month|year|yr|seat|user))/i.test(pieces[k].text)) {
            periodIdx = k;
            break;
          }
        }
        let nowIdx = -1;
        if (periodIdx > 0) {
          for (let k = periodIdx - 1; k >= 0; k--) {
            if (!pieces[k].struck && PRICE_ONLY.test(pieces[k].text)) {
              nowIdx = k;
              break;
            }
          }
        }
        if (nowIdx < 0) {
          nowIdx = pieces.findIndex((p) => !p.struck && PRICE_ONLY.test(p.text));
        }
        if (nowIdx < 0) return;
        now = pieces[nowIdx].text.match(PRICE_TOKEN)?.[0]?.replace(/\s+/g, '') ?? null;
        if (!now) return;

        for (let k = 0; k < pieces.length; k++) {
          const pieceText = pieces[k].text;
          const priceText = pieceText.match(PRICE_TOKEN)?.[0];
          if (!priceText) continue;
          const value = priceText.replace(/\s+/g, '');
          // A "was" price always precedes the current one; a struck item in a
          // per-component breakdown below it is not the old plan price.
          if (pieces[k].struck && k < nowIdx && !was) was = value;
          if (!save && /save\s/i.test(pieceText) && value !== now) save = value;
        }
        // The discount badge is its own piece ("66% OFF") with no price in it.
        for (const piece of pieces) {
          const pct = piece.text.match(/(\d{1,3})\s*%/);
          if (pct && !off) off = pct[1];
        }
        if (was === now) was = null;

        // Plan name: the nearest short, number-free label before the price.
        // Ribbons ("BEST VALUE") and CTAs ("Explore Demo") sit in the same card,
        // so both are skipped. The lookahead keeps real tier names that merely
        // start like a CTA — "Starter" must not be read as the verb "start".
        const isNameish = (t: string) =>
          t.length <= 48 &&
          !/\d/.test(t) &&
          !/\?/.test(t) &&
          !/^(?:one[- ]time|\/\s*(?:mo|month|year))/i.test(t) &&
          !/^(?:explore|live demo|demo|buy|get|start|see|view|learn|preview|download|try|check|included|what you|add to cart)(?=\s|$)/i.test(t) &&
          !/^[$€£]/.test(t);
        let planName: string | null = null;
        let nameFallback: string | null = null;
        for (let k = Math.max(0, nowIdx - 4); k < nowIdx; k++) {
          const t = pieces[k].text;
          if (!isNameish(t)) continue;
          if (/[a-z]/.test(t)) {
            planName = t;
            break;
          }
          if (!nameFallback) nameFallback = t;
        }
        const label = planName ?? nameFallback;
        // A hero banner ("Get X — from $59") has a price but no plan name; it is
        // not a plan and must not displace the real cards.
        if (!label) return;

        const bits = [`${label}: ${now}`];
        // Cards often render "$99one-time" in adjacent spans, so no word
        // boundary survives the text flattening.
        if (/one[- ]time/i.test(cardText)) bits.push('one-time');
        if (was) {
          bits.push(off ? `(was ${was}, ${off}% off)` : save && save !== now ? `(was ${was}, save ${save})` : `(was ${was})`);
        } else if (off) bits.push(`(${off}% off)`);
        else if (save && save !== now) bits.push(`(save ${save})`);
        const line = bits.join(' ');
        // A marketing page can embed a live demo storefront: those "Add to Cart"
        // product cards (a furniture grid on the Nazmart page) are not licence
        // tiers. Classify now, decide after every card is seen.
        if (PLAN_SIGNAL.test(`${label} ${line} ${ctaLabel} ${cardText}`)) push(planLines, line, 220);
        else push(otherCards, line, 220);
      });

    // Prefer licence/plan-shaped cards. Demo grids are only used when the page
    // shows nothing plan-shaped at all (a plain "Starter/Pro" pricing table).
    if (!planLines.length) {
      for (const l of otherCards) push(planLines, l, 220);
    }

    // Once structured cards are found, the looser passes below only add short
    // supporting lines — long hero paragraphs that merely mention a price are
    // noise (and used to crowd the real plans out of the 6-line budget).
    const havePriceCards = planLines.length > 0;
    let extraPlanLines = 0;
    const planPush = (text: string, limit = 300) => {
      if (havePriceCards && text.length > 200) return;
      // "01Purchase on CodeCanyon…" is how-to copy, not a plan.
      if (havePriceCards && /^(?:\d{1,2})?\s*(?:purchase|buy)\b/i.test(text)) return;
      // Supporting lines must be about the offer itself, not demo content.
      if (havePriceCards && !/(?:license|bundle|pack|plan|tier|price|one[- ]time|total value|not include)/i.test(text)) return;
      // Structured cards are the answer; two supporting lines are enough to
      // cover notes like "plugins are only in the bundle".
      if (havePriceCards && extraPlanLines >= 2) return;
      const before = planLines.length;
      push(planLines, text, havePriceCards ? 200 : limit);
      if (planLines.length > before) extraPlanLines++;
    };

    // 2) Plan cards: containers that hold a heading AND a real quoted price.
    //    Catches Tailwind-style cards whose class names say nothing.
    root.find('div, section, article, li').each((_i, el) => {
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      if (text.length < 100 || text.length > 900) return;
      if (!STRONG_PRICE.test(text)) return;
      if (!$(el).find('h1,h2,h3,h4').length) return;
      planPush(text, 300);
    });

    // 3) Semantic lines (headings, list items, price classes) — covers simpler
    //    markup and catches the free/entry plan.
    const headingOf = (el: any): string => {
      const node = $(el);
      const own = node.is('h1,h2,h3,h4') ? node.text().trim() : '';
      if (own) return own;
      const prev = node.prevAll('h1,h2,h3,h4').first().text().trim();
      if (prev) return prev;
      return node.closest('section, article, li, div').find('h1,h2,h3,h4').first().text().trim();
    };

    root.find('h1,h2,h3,h4,li,p,[class*="price"],[class*="plan"],[class*="card"]').each((_i, el) => {
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      if (!text || text.length > 900) return;
      const strong = STRONG_PRICE.test(text);
      const offer = OFFER_SIGNAL.test(text);
      if (!strong && !offer) return;

      const heading = headingOf(el);
      // "Are the Flutter apps included?: $99" is an FAQ row, not a plan.
      if (/\?\s*$/.test(heading) || /\?\s*:/.test(text)) return;
      const line = heading && !text.toLowerCase().startsWith(heading.toLowerCase())
        ? `${heading}: ${text}`
        : text;
      if (strong) planPush(line);
      // Don't duplicate whole pricing cards into the offers bucket, and skip
      // long paragraphs that merely say "we offer…". A real promotion carries a
      // figure — prose like "after-sale support" is not an offer.
      if (offer && !strong && !/\?/.test(text) && isPromoShaped(text) && text.length <= 120 && !/coupon management|you can create|e\.g\.|providers can|admin panel/i.test(text)) push(offerLines, line, 120);
    });

    // 4) Offer windows: promotions often live inside card markup ("40% off",
    //    "code BF40"). Scan around those tokens; plan windows are only used
    //    when no card structure was found. Snippets are only kept when they
    //    carry a real figure, so feature copy ("create a coupon") stays out.
    const flat = root.text().replace(/\s+/g, ' ').trim();
    const words = flat.split(' ');
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      const priceHit = STRONG_PRICE.test(word) || /\d[\d,.]*\s?\/(?:mo|month|yr|year)\b/i.test(word);
      const offerHit = OFFER_SIGNAL.test(word);
      if (!priceHit && !offerHit) continue;
      const span = offerHit && !priceHit ? 6 : 35;
      const snippet = words.slice(Math.max(0, i - span), Math.min(words.length, i + span)).join(' ');
      if (offerHit && !priceHit) {
        // Keep only promo-shaped lines (percent off, a code, a named sale). A
        // feature table mentioning "$39" or FAQ copy about coupons is not an offer.
        if (isPromoShaped(snippet) && snippet.length <= 120 && !/coupon management|you can create|e\.g\.|providers can|admin panel/i.test(snippet)) push(offerLines, snippet, 120);
      } else if (priceHit && planLines.length < 8) {
        planPush(snippet, 260);
      }
    }

    if (!offerLines.length && !planLines.length) return null;

    const parts: string[] = [];
    if (pageTitle) parts.push(`Page: ${pageTitle}`);
    parts.push(`URL: ${url}`);
    if (offerLines.length) {
      parts.push(`Offers / promotions:\n${offerLines.slice(0, 4).map((l) => `- ${l}`).join('\n')}`);
    }
    if (planLines.length) {
      parts.push(`Plans / pricing:\n${planLines.slice(0, 6).map((l) => `- ${l}`).join('\n')}`);
    }
    return parts.join('\n\n').slice(0, MAX_PROMPT_CHARS);
  }
}
