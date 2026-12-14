import { Inject, Injectable, Logger } from '@nestjs/common';
import type IORedis from 'ioredis';
import * as cheerio from 'cheerio';
import { createHash } from 'crypto';

/**
 * The pages a visitor asks about by name rather than by content: roadmap,
 * changelog, docs, API reference, status page and app downloads. They are not
 * Knowledge Base entries — they live in the site's own navigation — so the bot
 * had no idea they existed and told a taskip.net visitor "we don't publish a
 * public roadmap" while https://roadmap.taskip.net/ sat in the site footer.
 */

/** Serve a cached map for this long, then re-read the site in the background. */
const LINKS_FRESH_MS = 24 * 60 * 60 * 1000;
/** A site's nav rarely changes; keep the map a week so a cold fetch is rare. */
const LINKS_REDIS_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Retry an empty map sooner — the site may have been down or behind a JS shell. */
const EMPTY_REDIS_TTL_SECONDS = 6 * 60 * 60;
const FETCH_TIMEOUT_MS = 6_000;
const FETCH_MAX_BYTES = 3 * 1024 * 1024;
const MAX_LABEL_CHARS = 60;
const MAX_LINKS = 8;

const USER_AGENT = 'Mozilla/5.0 (compatible; CortexBot/1.0; +https://cortex.xgenious.com)';

export type SiteResourceKind = 'roadmap' | 'changelog' | 'docs' | 'api' | 'status' | 'download';

export interface SiteResourceLink {
  kind: SiteResourceKind;
  /** Anchor text as the site writes it ("Roadmap", "API Docs", "Download Apps"). */
  label: string;
  url: string;
}

export interface SiteLinksSnapshot {
  links: SiteResourceLink[];
  sourceUrl: string;
  fetchedAt: string;
}

/** App stores are linked from the nav even though they are not on our domain. */
const APP_STORE_HOSTS = new Set(['apps.apple.com', 'play.google.com']);

/**
 * Classification runs on the anchor text first and the href second, in this
 * order. Order matters: the changelog lives at roadmap.taskip.net/t/changelog,
 * and "API Docs" also reads as docs — the more specific kind has to win.
 */
const RULES: { kind: SiteResourceKind; label: RegExp; href: RegExp }[] = [
  { kind: 'changelog', label: /change\s*log|release\s*notes?|what'?s\s+new/i, href: /changelog|change-log|release-notes|whats-new/i },
  { kind: 'api', label: /\bapi\b[^a-z0-9]{0,4}(?:docs?|documentation|reference)\b|\b(?:docs?|documentation|reference)\b[^a-z0-9]{0,4}\bapi\b|developer\s+docs?|public\s+api/i, href: /api[-_]?docs?|api[-_]?reference|public[-_]?api|developer[-_]?docs?/i },
  { kind: 'docs', label: /^(?:docs?|documentation|help(?:\s*center)?|knowledge\s*base|guides?|developer\s+docs?|support\s+docs?)\b/i, href: /(?:^|[./])docs?(?:[./]|$)|documentation|help[-_]?center|knowledge[-_]?base/i },
  { kind: 'status', label: /status(?:\s*page)?|\buptime\b|system\s+status/i, href: /status|uptime/i },
  { kind: 'download', label: /download|desktop\s+apps?|mobile\s+app|app\s+store|google\s+play|\bios\b|\bandroid\b/i, href: /download|\/apps?\b|app[-_]?store|play\.google\.com|apps\.apple\.com/i },
  { kind: 'roadmap', label: /road\s*map|what'?s\s+next|coming\s+soon|feature\s+requests?/i, href: /road\s*map|feature[-_]?requests?|canny\.io|featurebase/i },
];

/** Lower-case, one line, no decorative arrows that make a label useless. */
function cleanLabel(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/[\u2192\u203a\u00bb]+$/g, '')
    .trim();
}

function sameSite(host: string, baseHost: string): boolean {
  const bare = baseHost.replace(/^www\./, '').toLowerCase();
  const target = host.toLowerCase().replace(/^www\./, '');
  return target === bare || target.endsWith(`.${bare}`);
}

/**
 * Read the resource links out of a site's own navigation. Exported so the
 * extraction can be exercised without Redis or the network.
 */
export function extractResourceLinks(html: string, baseUrl: string): SiteResourceLink[] {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return [];
  }
  const $ = cheerio.load(html);
  $('script, style, noscript, template, svg').remove();

  const seen = new Set<SiteResourceKind>();
  const links: SiteResourceLink[] = [];

  $('a[href]').each((_i, el) => {
    if (links.length >= MAX_LINKS) return;
    const node = $(el);
    let label = cleanLabel(node.text());
    if (!label) label = cleanLabel(node.attr('aria-label') ?? node.attr('title') ?? '');
    if (!label || label.length > MAX_LABEL_CHARS) return;

    const href = (node.attr('href') ?? '').trim();
    if (!href || /^(?:#|mailto:|tel:|javascript:|data:)/i.test(href)) return;

    let target: URL;
    try {
      target = new URL(href, base);
    } catch {
      return;
    }
    if (!/^https?:$/.test(target.protocol)) return;

    const host = target.hostname.toLowerCase();
    const isAppStore = APP_STORE_HOSTS.has(host);

    for (const rule of RULES) {
      // App-store links are the only off-site links we keep; they answer
      // "is there a mobile app?" with the real listing.
      if (rule.kind !== 'download' && !sameSite(host, base.hostname)) continue;
      if (rule.kind === 'download' && !sameSite(host, base.hostname) && !isAppStore) continue;

      const matchedLabel = rule.label.test(label);
      const matchedHref = rule.href.test(`${host}${target.pathname}`);
      // A bare "Status" / "Docs" label is enough; otherwise require one signal.
      if (!matchedLabel && !matchedHref) continue;
      // An off-site link with a generic label ("Apps") is noise, not a resource.
      if (!matchedLabel && isAppStore) continue;

      if (seen.has(rule.kind)) return;
      seen.add(rule.kind);
      links.push({ kind: rule.kind, label, url: target.toString() });
      return;
    }
  });

  return links;
}

@Injectable()
export class LivechatSiteLinksService {
  private readonly logger = new Logger(LivechatSiteLinksService.name);

  constructor(@Inject('LIVECHAT_REDIS') private readonly redis: IORedis) {}

  private cacheKey(origin: string): string {
    return `livechat:links:v1:${createHash('sha1').update(origin).digest('hex').slice(0, 24)}`;
  }

  /**
   * Public resource pages for a site, read from the site's own home page and
   * cached. Never throws and never blocks a reply for more than the fetch
   * budget — a missing map only means the bot must answer honestly instead of
   * guessing.
   */
  async getForSite(origin: string | null | undefined): Promise<SiteLinksSnapshot | null> {
    const base = this.normalizeOrigin(origin);
    if (!base) return null;
    const key = this.cacheKey(base);

    const cached = await this.read(key);
    if (cached) {
      const age = Date.now() - Date.parse(cached.fetchedAt);
      if (!cached.links.length || !Number.isFinite(age) || age <= LINKS_FRESH_MS) return cached;
      void this.fetchAndStore(base, key).catch(() => undefined);
      return cached;
    }

    try {
      return await this.fetchAndStore(base, key);
    } catch (err) {
      this.logger.warn(`site links fetch failed for ${base}: ${(err as Error).message}`);
      // Cache the miss briefly so a broken site doesn't add seconds to every
      // resource question.
      const empty: SiteLinksSnapshot = { links: [], sourceUrl: base, fetchedAt: new Date().toISOString() };
      await this.write(key, empty, EMPTY_REDIS_TTL_SECONDS);
      return empty;
    }
  }

  /** Drop a site's cached map (used when its origin changes). */
  async invalidate(origin: string | null | undefined): Promise<void> {
    const base = this.normalizeOrigin(origin);
    if (!base) return;
    await this.redis.del(this.cacheKey(base)).catch(() => undefined);
  }

  private normalizeOrigin(raw: string | null | undefined): string | null {
    if (!raw) return null;
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(parsed.protocol)) return null;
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
    if (isPrivate) return null;
    return parsed.origin;
  }

  private async fetchAndStore(base: string, key: string): Promise<SiteLinksSnapshot> {
    const html = await this.fetchHtml(base);
    const links = extractResourceLinks(html, base);
    const snapshot: SiteLinksSnapshot = { links, sourceUrl: base, fetchedAt: new Date().toISOString() };
    await this.write(key, snapshot, links.length ? LINKS_REDIS_TTL_SECONDS : EMPTY_REDIS_TTL_SECONDS);
    if (links.length) {
      this.logger.log(`site links for ${base}: ${links.map((l) => `${l.kind}→${l.url}`).join(', ')}`);
    }
    return snapshot;
  }

  private async fetchHtml(url: string): Promise<string> {
    const axios = (await import('axios')).default;
    try {
      const res = await axios.get(url, {
        responseType: 'text',
        timeout: FETCH_TIMEOUT_MS,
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

  private async read(key: string): Promise<SiteLinksSnapshot | null> {
    try {
      const raw = await this.redis.get(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as SiteLinksSnapshot;
      if (!Array.isArray(parsed?.links) || !parsed?.fetchedAt) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private async write(key: string, snapshot: SiteLinksSnapshot, ttlSeconds: number): Promise<void> {
    await this.redis.set(key, JSON.stringify(snapshot), 'EX', ttlSeconds).catch(() => undefined);
  }
}
