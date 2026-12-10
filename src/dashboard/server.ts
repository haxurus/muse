import {createServer, IncomingMessage, Server, ServerResponse} from 'node:http';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {HttpError} from '../control/http.js';
import {parseLogLimit} from '../utils/log-buffer.js';
import DashboardAuth from './auth.js';
import type {DashboardConfig} from './config.js';
import {DashboardHttpError, describeUpstreamError, readJsonBody, redirect, send, sendJson} from './http.js';
import {MAX_BRANDING_BODY_BYTES, sanitizeBrandingProfile} from '../plans/branding.js';
import {DICTIONARIES, LOCALES, Locale, escapeHtml, isLocale, localizedPath, preferredLocale, renderPage} from './i18n.js';
import OrchestratorClient, {BlockKind, GuildSettingsUpdate, StatusChannelUpdate, SuperActor} from './orchestrator-client.js';
import FixedWindowRateLimiter from './rate-limit.js';
import {homeStructuredData, robotsTxt, sitemapXml} from './seo.js';
import {contactList, pricingMarkup, type PublicContacts, type PublicInfo} from './pricing.js';
import {LegalDataSource, type LegalData} from './legal-data.js';
import {footerMarkup, isLegalDoc, legalPageMarkup, type LegalDoc} from './legal-pages.js';
import type {DashboardSession} from './session-store.js';

const STATIC_ROOT = path.join(process.cwd(), 'dashboard');

type StaticAsset = {
  contentType: string;
  body: Buffer;
  cacheControl: string;
};

const NO_STORE = 'no-store';
const FONT_CACHE = 'public, max-age=604800';
/** Icons and the social preview change rarely; a day keeps crawlers and link previews cheap. */
const IMAGE_CACHE = 'public, max-age=86400';

const staticAsset = (fileName: string, contentType: string, cacheControl = NO_STORE): StaticAsset => ({
  contentType,
  body: readFileSync(path.join(STATIC_ROOT, fileName)),
  cacheControl,
});

const HTML = 'text/html; charset=utf-8';
const JSON_TYPE = 'application/json; charset=utf-8';

/** HTML templates (rendered once per language at startup, see i18n.ts). */
/** Public info (contacts, promotions) is cached briefly, like Sentinel's 30 s public info cache. */
const PUBLIC_INFO_TTL_MS = 30_000;

/** Rendered per request: promotions and contacts come from the orchestrator. */
const PRICING_TEMPLATE = readFileSync(path.join(STATIC_ROOT, 'pricing.html'), 'utf8');
/** "Access on request" page for anyone who is not the super admin (closed access). */
const ACCESS_TEMPLATE = readFileSync(path.join(STATIC_ROOT, 'access.html'), 'utf8');
/** Privacy, terms and legal notes (legal-pages.ts), rendered from the legal data. */
const LEGAL_TEMPLATE = readFileSync(path.join(STATIC_ROOT, 'legal.html'), 'utf8');

const TEMPLATES = {
  home: readFileSync(path.join(STATIC_ROOT, 'home.html'), 'utf8'),
  app: readFileSync(path.join(STATIC_ROOT, 'index.html'), 'utf8'),
};

type PageName = keyof typeof TEMPLATES;

/** Path of each page after the language prefix (used by the IT/EN switcher). */
const PAGE_PATHS: Record<PageName, string> = {
  home: '',
  app: '/dashboard',
};

/** Every file the dashboard serves is loaded once at startup from this fixed allowlist. */
const STATIC_ASSETS = new Map<string, StaticAsset>([
  ['/assets/dashboard.css', staticAsset('dashboard.css', 'text/css; charset=utf-8')],
  ['/assets/dashboard.js', staticAsset('dashboard.js', 'text/javascript; charset=utf-8')],
  ['/assets/home.js', staticAsset('home.js', 'text/javascript; charset=utf-8')],
  ['/assets/pricing.js', staticAsset('pricing.js', 'text/javascript; charset=utf-8')],
  ['/assets/i18n/it.json', staticAsset('i18n/it.json', JSON_TYPE)],
  ['/assets/i18n/en.json', staticAsset('i18n/en.json', JSON_TYPE)],
  ['/assets/fonts/Geist-Variable.woff2', staticAsset('fonts/Geist-Variable.woff2', 'font/woff2', FONT_CACHE)],
  ['/assets/fonts/GeistMono-Variable.woff2', staticAsset('fonts/GeistMono-Variable.woff2', 'font/woff2', FONT_CACHE)],
  ['/assets/fonts/OFL.txt', staticAsset('fonts/OFL.txt', 'text/plain; charset=utf-8', FONT_CACHE)],
  ['/assets/og-image.png', staticAsset('og-image.png', 'image/png', IMAGE_CACHE)],
  ['/favicon.ico', staticAsset('favicon.ico', 'image/x-icon', IMAGE_CACHE)],
  ['/favicon.svg', staticAsset('favicon.svg', 'image/svg+xml', IMAGE_CACHE)],
  ['/apple-touch-icon.png', staticAsset('apple-touch-icon.png', 'image/png', IMAGE_CACHE)],
]);

const NOINDEX = {'x-robots-tag': 'noindex, nofollow'};
const VARY_LANGUAGE = {vary: 'accept-language'};

/**
 * Path of the signed-in app (server list) below the language prefix:
 * /it/dashboard and /en/dashboard. The public home pages are /it and /en.
 */
export const DASHBOARD_PATH = '/dashboard';

/** Anchor of the super-admin "Nuovo server" invite card inside the dashboard. */
export const NEW_SERVER_ANCHOR = 'nuovo-server';

const SNOWFLAKE = /^\d{17,20}$/u;
const WORKER_ID = /^muse-\d{2}$/u;
/** Log sources of the super console: a bot, or the orchestrator itself. */
const LOG_SOURCE = /^(?:muse-\d{2}|orchestrator)$/u;
const MAX_BLOCK_REASON_LENGTH = 500;
const MAX_LEAVE_WORKERS = 32;
const MAX_MENTION_ROLES = 10;
/** Coupon codes in URLs (normalized to upper case by the orchestrator). */
const COUPON_PATH = /^[\w-]{3,32}$/u;

/**
 * Bot invite permissions: View Channels, Send Messages, Embed Links, Read Message History,
 * Connect, Speak, Change Nickname (Brand plan: the bot's own name and banner) and View Audit
 * Log (closed access: who added the bot).
 */
export const BOT_INVITE_PERMISSIONS = '70339712';

export const botInviteUrl = (botId: string): string =>
  `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(botId)}&scope=bot+applications.commands&permissions=${BOT_INVITE_PERMISSIONS}`;

const sendAsset = (response: ServerResponse, asset: StaticAsset, extraHeaders: Record<string, string> = {}): void => {
  send(response, 200, asset.contentType, asset.body, {'cache-control': asset.cacheControl, ...extraHeaders});
};

const avatarUrl = (userId: string, avatar?: string | null): string | null =>
  avatar ? `https://cdn.discordapp.com/avatars/${userId}/${avatar}.png?size=128` : null;

const guildIconUrl = (guildId: string, icon?: string | null): string | null =>
  icon ? `https://cdn.discordapp.com/icons/${guildId}/${icon}.png?size=128` : null;

const routeSegments = (request: IncomingMessage, publicUrl: URL): string[] =>
  new URL(request.url ?? '/', publicUrl).pathname.split('/').filter(Boolean);

/** App views below a language prefix: dashboard, super, server/:snowflake (exact segments). */
const isAppRoute = (segments: string[]): boolean =>
  (segments.length === 1 && (segments[0] === 'dashboard' || segments[0] === 'super'))
  || (segments.length === 2 && segments[0] === 'server' && SNOWFLAKE.test(segments[1]));

/** The old "still in development" notice; its links now lead to the access page. */
const isDevelopmentRoute = (segments: string[]): boolean =>
  segments.length === 1 && segments[0] === 'development';

/** `?lang=it|en` when valid, otherwise the Accept-Language preference. */
export const requestLocale = (request: IncomingMessage, url: URL): Locale => {
  const lang = url.searchParams.get('lang');
  return isLocale(lang) ? lang : preferredLocale(request.headers['accept-language']);
};

type MutationResult = {
  statusCode: number;
  body: unknown;
};

type MutationAudit = {
  action: string;
  guildId?: string;
  groupId?: string;
  workerIds?: string[];
  subjectKind?: BlockKind;
  subjectId?: string;
};

type GuildMutationAudit = MutationAudit & {guildId: string};

const auditMutation = (session: DashboardSession, audit: MutationAudit, outcome: string): void => {
  console.log(JSON.stringify({
    event: 'dashboard_mutation',
    timestamp: new Date().toISOString(),
    userId: session.user.id,
    guildId: audit.guildId ?? null,
    action: audit.action,
    ...(audit.groupId === undefined ? {} : {groupId: audit.groupId}),
    ...(audit.subjectKind === undefined ? {} : {subjectKind: audit.subjectKind}),
    ...(audit.subjectId === undefined ? {} : {subjectId: audit.subjectId}),
    workerCount: audit.workerIds?.length ?? null,
    workerIds: audit.workerIds ?? null,
    outcome,
  }));
};

const superActor = (session: DashboardSession): SuperActor => ({
  userId: session.user.id,
  username: session.user.username,
});

const readBlockReason = async (request: IncomingMessage): Promise<string | undefined> => {
  const input = await readJsonBody(request);
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new HttpError(400, 'request body must be an object');
  }

  const {reason} = input as {reason?: unknown};
  if (reason === undefined || reason === null) {
    return undefined;
  }

  if (typeof reason !== 'string' || reason.length > MAX_BLOCK_REASON_LENGTH) {
    throw new HttpError(400, `reason must be a string of at most ${MAX_BLOCK_REASON_LENGTH} characters`);
  }

  const trimmed = reason.trim();
  return trimmed === '' ? undefined : trimmed;
};

/** Entries of a bot's status lists that belong to one server (`key` holds the server id). */
const ofGuild = (items: unknown, key: 'id' | 'guildId', guildId: string): unknown[] =>
  Array.isArray(items) ? items.filter(item => (item as Record<string, unknown> | null)?.[key] === guildId) : [];

/**
 * A bot's status as the admins of one server may see it. The orchestrator answers with the whole
 * status: every server the bot is in (name, owner, member count) and every player.
 */
const scopeWorkerToGuild = <T extends {value?: Record<string, unknown>}>(worker: T, guildId: string): T => {
  const status = worker.value?.status;
  if (typeof status !== 'object' || status === null) {
    return worker;
  }

  const {guilds, players} = status as {guilds?: unknown; players?: unknown};
  return {
    ...worker,
    value: {
      ...worker.value,
      status: {...status, guilds: ofGuild(guilds, 'id', guildId), players: ofGuild(players, 'guildId', guildId)},
    },
  };
};

const unauthorized = (): DashboardHttpError =>
  new DashboardHttpError(401, 'authentication required', {code: 'UNAUTHORIZED'});

export type DashboardServerDependencies = {
  auth?: DashboardAuth;
  orchestrator?: OrchestratorClient;
  legalData?: LegalDataSource;
};

/** Public contacts are the brand of the legal data file (never the legal owner). */
const brandContacts = (data: LegalData): PublicContacts =>
  ({email: data.brand.contactEmail, discord: data.brand.discord, url: data.brand.website});

export default class DashboardServer {
  private server?: Server;
  private readonly auth: DashboardAuth;
  private readonly orchestrator: OrchestratorClient;
  private readonly legal: LegalDataSource;
  /** Home and app pages, rendered again only when the legal data (footer) changes. */
  private rendered?: {data: LegalData; pages: Record<PageName, Record<Locale, Buffer>>};
  /** Crawler files (robots.txt, sitemap.xml), generated from the public origin at startup. */
  private readonly crawlerFiles: Map<string, StaticAsset>;
  private publicInfoCache?: {at: number; info: PublicInfo};
  /** 120 requests per minute per session (or per client address when anonymous) on /api and /auth. */
  private readonly rateLimiter: FixedWindowRateLimiter;

  constructor(private readonly config: DashboardConfig, dependencies: DashboardServerDependencies = {}) {
    this.orchestrator = dependencies.orchestrator ?? new OrchestratorClient(config);
    this.auth = dependencies.auth ?? new DashboardAuth(config, {
      isUserBlocked: async userId => this.orchestrator.isUserBlocked(userId),
    });
    this.rateLimiter = new FixedWindowRateLimiter();
    this.legal = dependencies.legalData ?? new LegalDataSource(config.legalDataUrl ?? null);
    this.legal.onLoad(data => {
      void this.syncInstallContacts(data);
    });

    const {origin} = config.publicUrl;
    this.crawlerFiles = new Map([
      ['/robots.txt', {contentType: 'text/plain; charset=utf-8', body: Buffer.from(robotsTxt(origin), 'utf8'), cacheControl: IMAGE_CACHE}],
      ['/sitemap.xml', {contentType: 'application/xml; charset=utf-8', body: Buffer.from(sitemapXml(origin), 'utf8'), cacheControl: IMAGE_CACHE}],
    ]);
  }

  get port(): number | undefined {
    const address = this.server?.address();
    return typeof address === 'object' && address !== null ? address.port : undefined;
  }

  async start(): Promise<void> {
    this.pages();
    this.legal.current();
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.config.port, this.config.host, () => {
        this.server!.off('error', reject);
        resolve();
      });
    });

    console.log(`Muse dashboard listening on ${this.config.host}:${this.config.port}`);
  }

  async close(): Promise<void> {
    this.auth.close();
    this.rateLimiter.close();
    if (!this.server) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      this.server!.close(error => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  }

  /** Home and app pages for the current legal data; a template error still fails at startup. */
  private pages(data = this.legal.current()): Record<PageName, Record<Locale, Buffer>> {
    if (this.rendered?.data !== data) {
      const {origin} = this.config.publicUrl;
      const render = (page: PageName): Record<Locale, Buffer> => {
        const rendered: Partial<Record<Locale, Buffer>> = {};
        for (const locale of LOCALES) {
          const markup = {structuredData: homeStructuredData(locale, origin), footerLegal: footerMarkup(data, locale)};
          rendered[locale] = Buffer.from(renderPage(TEMPLATES[page], locale, PAGE_PATHS[page], {origin}, markup), 'utf8');
        }

        return rendered as Record<Locale, Buffer>;
      };

      this.rendered = {data, pages: {home: render('home'), app: render('app')}};
    }

    return this.rendered.pages;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(request.url ?? '/', this.config.publicUrl);
    } catch {
      // "GET //" does not parse; left uncaught, the rejection would stop the process.
      sendJson(response, 400, {error: 'invalid request target'});
      return;
    }

    const {pathname} = url;

    try {
      if (request.method === 'GET' && pathname === '/health') {
        sendJson(response, 200, {ok: true});
        return;
      }

      // Static assets and HTML views are not limited; the API and the login routes are.
      if (pathname.startsWith('/api/') || pathname.startsWith('/auth/')) {
        const decision = this.rateLimiter.consume(this.rateLimitKey(request));
        if (!decision.allowed) {
          sendJson(response, 429, {error: 'too many requests', code: 'RATE_LIMITED'}, {
            'retry-after': String(decision.retryAfterSeconds),
          });
          return;
        }
      }

      if (request.method === 'GET' && await this.handlePage(request, response, url)) {
        return;
      }

      if (request.method === 'GET' && pathname === '/auth/discord') {
        this.auth.begin(response, requestLocale(request, url));
        return;
      }

      if (request.method === 'GET' && pathname === '/auth/discord/callback') {
        await this.auth.callback(request, response);
        return;
      }

      if (request.method === 'POST' && pathname === '/auth/logout') {
        await this.auth.logout(request, response, requestLocale(request, url));
        return;
      }

      if (request.method === 'GET' && pathname === '/api/session') {
        await this.sessionResponse(request, response);
        return;
      }

      const segments = routeSegments(request, this.config.publicUrl);
      if (segments[0] === 'api' && segments[1] === 'super') {
        await this.handleSuper(request, response, segments.slice(2));
        return;
      }

      if (segments.length === 3 && segments[0] === 'api' && segments[1] === 'me' && segments[2] === 'data' && request.method === 'DELETE') {
        await this.deleteOwnData(request, response);
        return;
      }

      if (segments[0] === 'api' && segments[1] === 'guilds') {
        const guildId = segments[2];

        if (segments.length === 3 && request.method === 'GET') {
          await this.guildResponse(request, response, guildId);
          return;
        }

        if (segments.length === 4 && segments[3] === 'export' && request.method === 'GET') {
          await this.exportGuild(request, response, guildId);
          return;
        }

        if (segments.length === 6 && segments[3] === 'privacy' && segments[4] === 'user' && request.method === 'DELETE') {
          await this.deleteGuildUserData(request, response, guildId, segments[5]);
          return;
        }

        if (segments.length === 3 && request.method === 'PATCH') {
          await this.updateGuild(request, response, guildId);
          return;
        }

        if (segments.length === 4 && segments[3] === 'branding' && request.method === 'PUT') {
          await this.updateBranding(request, response, guildId);
          return;
        }

        if (segments.length === 4 && segments[3] === 'groups' && request.method === 'POST') {
          await this.createGroup(request, response, guildId);
          return;
        }

        if (segments.length === 5 && segments[3] === 'groups' && request.method === 'PATCH') {
          await this.updateGroup(request, response, guildId, segments[4]);
          return;
        }

        if (segments.length === 5 && segments[3] === 'groups' && request.method === 'DELETE') {
          await this.deleteGroup(request, response, guildId, segments[4]);
          return;
        }
      }

      sendJson(response, 404, {error: 'not found'});
    } catch (error: unknown) {
      this.sendError(request, response, pathname, error);
    }
  }

  private sendError(request: IncomingMessage, response: ServerResponse, pathname: string, error: unknown): void {
    const statusCode = error instanceof HttpError ? error.statusCode : 500;
    const message = error instanceof HttpError ? error.message : 'request failed';
    const details = error instanceof DashboardHttpError ? error.details : {};

    if (statusCode >= 500) {
      // Log only the error class and upstream HTTP status, never messages that may echo secrets.
      const failure = describeUpstreamError(error);
      const causeName = details.causeName ?? failure.name;
      const causeStatus = details.causeStatus ?? failure.statusCode;
      console.error(`Dashboard request failed: ${request.method ?? 'UNKNOWN'} ${pathname} status=${statusCode} error=${causeName} upstreamStatus=${causeStatus === undefined ? 'none' : causeStatus}`);
    }

    if (response.headersSent) {
      response.destroy();
      return;
    }

    sendJson(
      response,
      statusCode,
      details.code === undefined ? {error: message} : {error: message, code: details.code},
      details.retryAfterSeconds === undefined ? {} : {'retry-after': String(details.retryAfterSeconds)},
    );
  }

  private async sessionResponse(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const session = this.auth.requireSession(request);
    const [discordGuilds, orchestratorGuilds] = await Promise.all([
      this.auth.manageableGuilds(session),
      this.orchestrator.guilds(),
    ]);

    const availableById = new Map(orchestratorGuilds.guilds.map(guild => [guild.id, guild]));
    const guilds = discordGuilds
      .filter(guild => availableById.has(guild.id))
      .map(guild => ({
        id: guild.id,
        name: guild.name,
        iconUrl: guildIconUrl(guild.id, guild.icon),
        owner: guild.owner,
        availableWorkers: availableById.get(guild.id)!.availableWorkers,
        planTier: availableById.get(guild.id)!.planTier ?? 'FREE',
      }))
      .sort((left, right) => left.name.localeCompare(right.name));

    sendJson(response, 200, {
      user: {
        id: session.user.id,
        username: session.user.username,
        displayName: session.user.global_name ?? session.user.username,
        avatarUrl: avatarUrl(session.user.id, session.user.avatar),
      },
      csrfToken: session.csrfToken,
      superAdmin: this.auth.isSuperAdmin(session),
      expiresAt: new Date(session.expiresAt).toISOString(),
      guilds,
    });
  }

  /**
   * The bots' closed-access DM lists the orchestrator's contacts, and the orchestrator has no
   * internet access: after each good read of the legal data the dashboard copies the brand
   * contacts there (only when they differ), as the super admin, labelled "piva.json" in the audit.
   */
  private async syncInstallContacts(data: LegalData): Promise<void> {
    const actorId = this.config.superAdminUserId;
    if (actorId === undefined) {
      return;
    }

    const wanted = brandContacts(data);
    const current = (await this.publicInfo())?.contacts;
    if (current?.email === wanted.email && current.discord === wanted.discord && current.url === wanted.url) {
      return;
    }

    try {
      await this.orchestrator.superSetConfig(
        {contactEmail: wanted.email ?? '', contactDiscord: wanted.discord ?? '', contactUrl: wanted.url ?? ''},
        {userId: actorId, username: 'piva.json'},
      );
      this.publicInfoCache = undefined;
    } catch (error: unknown) {
      console.warn(`Could not copy the public contacts to the orchestrator: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Contacts and promotions for the pricing page; null when the orchestrator does not answer. */
  private async publicInfo(): Promise<PublicInfo | null> {
    const cached = this.publicInfoCache;
    if (cached && Date.now() - cached.at < PUBLIC_INFO_TTL_MS) {
      return cached.info;
    }

    try {
      const info = await this.orchestrator.publicInfo();
      this.publicInfoCache = {at: Date.now(), info};
      return info;
    } catch {
      return null;
    }
  }

  /** The public pricing page (indexable), rendered with the live contacts and promotions. */
  private async sendPricing(response: ServerResponse, locale: Locale): Promise<void> {
    const {origin} = this.config.publicUrl;
    const legal = this.legal.current();
    const html = renderPage(PRICING_TEMPLATE, locale, '/pricing', {origin}, {
      ...pricingMarkup(locale, origin, await this.publicInfo(), brandContacts(legal)),
      footerLegal: footerMarkup(legal, locale),
    });
    send(response, 200, HTML, Buffer.from(html, 'utf8'), {'cache-control': NO_STORE, 'content-language': locale});
  }

  private async sendAccess(response: ServerResponse, locale: Locale): Promise<void> {
    const {origin} = this.config.publicUrl;
    const info = await this.publicInfo();
    const legal = this.legal.current();
    const html = renderPage(ACCESS_TEMPLATE, locale, '/access', {origin}, {
      contactList: contactList(brandContacts(legal), locale),
      footerLegal: footerMarkup(legal, locale),
      accessUnavailable: info ? '' : `<div class="notice notice-warn">${escapeHtml(DICTIONARIES[locale].access.unavailable)}</div>`,
    });
    send(response, 200, HTML, Buffer.from(html, 'utf8'), {'cache-control': NO_STORE, 'content-language': locale, ...NOINDEX});
  }

  private sendLegal(response: ServerResponse, doc: LegalDoc, locale: Locale): void {
    const legal = this.legal.current();
    const html = renderPage(LEGAL_TEMPLATE, locale, `/${doc}`, {origin: this.config.publicUrl.origin}, {
      ...legalPageMarkup(doc, legal, locale),
      footerLegal: footerMarkup(legal, locale),
    });
    send(response, 200, HTML, Buffer.from(html, 'utf8'), {'cache-control': NO_STORE, 'content-language': locale});
  }

  private sendPage(response: ServerResponse, page: PageName, locale: Locale): void {
    send(response, 200, HTML, this.pages()[page][locale], {
      'cache-control': NO_STORE,
      'content-language': locale,
      ...(page === 'home' ? {} : NOINDEX),
    });
  }

  /** Redirect chosen from Accept-Language (or ?lang=), so caches must vary on it. */
  private redirectLocalized(response: ServerResponse, target: string): void {
    redirect(response, new URL(target, this.config.publicUrl).toString(), [], VARY_LANGUAGE);
  }

  /**
   * Serves the HTML views and the allowlisted static assets. Returns false when the path is not a page.
   * Views live under /it and /en; "/" and the old unprefixed paths redirect by language.
   */
  private async handlePage(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const {pathname} = url;
    const asset = STATIC_ASSETS.get(pathname) ?? this.crawlerFiles.get(pathname);
    if (asset) {
      sendAsset(response, asset);
      return true;
    }

    if (pathname === '/') {
      this.redirectLocalized(response, localizedPath(preferredLocale(request.headers['accept-language'])));
      return true;
    }

    // Exact segments: "/it/" or "/it/dashboard/" are not views.
    const segments = pathname.slice(1).split('/');
    const [first, ...rest] = segments;
    if (isLocale(first)) {
      return this.handleLocalizedPage(response, first, rest);
    }

    if (isAppRoute(segments) || isDevelopmentRoute(segments)) {
      // Pre-i18n bookmarks and links: keep the query (?login=...) and add the language prefix.
      this.redirectLocalized(response, `${localizedPath(requestLocale(request, url), pathname)}${url.search}`);
      return true;
    }

    if (pathname === '/add') {
      this.add(request, response, requestLocale(request, url));
      return true;
    }

    if (segments.length === 2 && segments[0] === 'invite') {
      await this.invite(request, response, segments[1], requestLocale(request, url));
      return true;
    }

    return false;
  }

  private async handleLocalizedPage(response: ServerResponse, locale: Locale, rest: string[]): Promise<boolean> {
    if (rest.length === 1 && rest[0] === 'pricing') {
      await this.sendPricing(response, locale);
      return true;
    }

    if (rest.length === 0) {
      // The public home pages are the only indexable HTML views.
      this.sendPage(response, 'home', locale);
      return true;
    }

    if (isAppRoute(rest)) {
      this.sendPage(response, 'app', locale);
      return true;
    }

    if (rest.length === 1 && isLegalDoc(rest[0])) {
      this.sendLegal(response, rest[0], locale);
      return true;
    }

    if (rest.length === 1 && rest[0] === 'access') {
      await this.sendAccess(response, locale);
      return true;
    }

    if (isDevelopmentRoute(rest)) {
      redirect(response, new URL(localizedPath(locale, '/access'), this.config.publicUrl).toString());
      return true;
    }

    return false;
  }

  /**
   * "Add to Discord" from the public pages. Muse is closed to new servers: only the super admin
   * lands on the dashboard invite card, everybody else on the "access on request" page.
   */
  private add(request: IncomingMessage, response: ServerResponse, locale: Locale): void {
    const session = this.auth.currentSession(request);
    const target = session !== undefined && this.auth.isSuperAdmin(session)
      ? `${localizedPath(locale, DASHBOARD_PATH)}#${NEW_SERVER_ANCHOR}`
      : localizedPath(locale, '/access');
    redirect(response, new URL(target, this.config.publicUrl).toString());
  }

  /**
   * Bot invite links. Anonymous visitors start the Discord login, other users see the access
   * page, and the super admin is sent to Discord's bot authorization page for that worker.
   * The bots' install gate refuses unauthorized servers even when an invite link leaks.
   */
  private async invite(request: IncomingMessage, response: ServerResponse, workerId: string, locale: Locale): Promise<void> {
    const session = this.auth.currentSession(request);
    if (!session) {
      redirect(response, new URL(`/auth/discord?lang=${locale}`, this.config.publicUrl).toString());
      return;
    }

    if (!this.auth.isSuperAdmin(session)) {
      redirect(response, new URL(localizedPath(locale, '/access'), this.config.publicUrl).toString());
      return;
    }

    if (!WORKER_ID.test(workerId)) {
      throw new HttpError(404, 'unknown bot');
    }

    const {workers} = await this.orchestrator.workers();
    const worker = workers.find(candidate => candidate.workerId === workerId);
    if (!worker) {
      throw new HttpError(404, 'unknown bot');
    }

    const botId = worker.ok ? worker.value?.bot?.id : undefined;
    if (typeof botId !== 'string' || !SNOWFLAKE.test(botId)) {
      throw new DashboardHttpError(503, 'bot is offline, retry shortly');
    }

    redirect(response, botInviteUrl(botId));
  }

  /** Session + super-admin gate for every /api/super endpoint. */
  private requireSuperAdmin(request: IncomingMessage): DashboardSession {
    const session = this.auth.currentSession(request);
    if (!session) {
      throw unauthorized();
    }

    this.assertSuperAdmin(session);
    return session;
  }

  private assertSuperAdmin(session: DashboardSession): void {
    if (!this.auth.isSuperAdmin(session)) {
      throw new DashboardHttpError(403, 'super admin required', {code: 'SUPER_ADMIN_REQUIRED'});
    }
  }

  private async handleSuper(request: IncomingMessage, response: ServerResponse, segments: string[]): Promise<void> {
    const route = segments.join('/');

    if (request.method === 'GET' && route === 'overview') {
      const session = this.requireSuperAdmin(request);
      sendJson(response, 200, await this.orchestrator.superOverview(superActor(session)));
      return;
    }

    if (request.method === 'GET' && route === 'bots') {
      this.requireSuperAdmin(request);
      sendJson(response, 200, {bots: await this.inviteBots()});
      return;
    }

    if (request.method === 'GET' && segments.length === 3 && segments[0] === 'guilds' && segments[2] === 'meta') {
      const session = this.requireSuperAdmin(request);
      if (!SNOWFLAKE.test(segments[1])) {
        throw new HttpError(400, 'guild id must be a Discord server id');
      }

      sendJson(response, 200, await this.orchestrator.superGuildMeta(segments[1], superActor(session)));
      return;
    }

    if (request.method === 'PUT' && segments.length === 3 && segments[0] === 'guilds' && segments[2] === 'plan') {
      await this.superPassThrough(request, response, {action: 'super.plan.put', guildId: SNOWFLAKE.test(segments[1]) ? segments[1] : undefined}, async (body, actor) => {
        if (!SNOWFLAKE.test(segments[1])) {
          throw new HttpError(400, 'guild id must be a Discord server id');
        }

        return this.orchestrator.superSetGuildPlan(segments[1], body, actor);
      });
      return;
    }

    if (request.method === 'GET' && route === 'install-grants') {
      const session = this.requireSuperAdmin(request);
      sendJson(response, 200, await this.orchestrator.superInstallGrants(superActor(session)));
      return;
    }

    if ((request.method === 'PUT' || request.method === 'DELETE') && segments.length === 2 && segments[0] === 'install-grants') {
      const guildId = SNOWFLAKE.test(segments[1]) ? segments[1] : undefined;
      await this.superPassThrough(request, response, {action: request.method === 'PUT' ? 'super.install.grant' : 'super.install.revoke', guildId}, async (body, actor) => {
        if (!guildId) {
          throw new HttpError(400, 'guild id must be a Discord server id');
        }

        return request.method === 'PUT'
          ? this.orchestrator.superGrantInstall(guildId, body, actor)
          : this.orchestrator.superRevokeInstall(guildId, actor);
      });
      return;
    }

    if (request.method === 'PUT' && route === 'config') {
      await this.superPassThrough(request, response, {action: 'super.config.put'}, async (body, actor) => this.orchestrator.superSetConfig(body, actor));
      this.publicInfoCache = undefined;
      return;
    }

    if (request.method === 'POST' && route === 'coupons') {
      await this.superPassThrough(request, response, {action: 'super.coupon.create'}, async (body, actor) => this.orchestrator.superCreateCoupon(body, actor), 201);
      return;
    }

    if ((request.method === 'PUT' || request.method === 'DELETE') && segments.length === 2 && segments[0] === 'coupons') {
      const code = segments[1];
      const audit: MutationAudit = {action: request.method === 'PUT' ? 'super.coupon.put' : 'super.coupon.delete', subjectId: COUPON_PATH.test(code) ? code : undefined};
      await this.superPassThrough(request, response, audit, async (body, actor) => {
        if (!COUPON_PATH.test(code)) {
          throw new HttpError(400, 'coupon code must have 3-32 letters, digits, "_" or "-"');
        }

        return request.method === 'PUT'
          ? this.orchestrator.superUpdateCoupon(code, body, actor)
          : this.orchestrator.superDeleteCoupon(code, actor);
      });
      return;
    }

    if (request.method === 'POST' && segments.length === 3 && segments[0] === 'guilds' && segments[2] === 'leave') {
      await this.superLeave(request, response, segments[1]);
      return;
    }

    if (segments.length === 3 && segments[0] === 'blocks' && (request.method === 'PUT' || request.method === 'DELETE')) {
      await this.superBlock(request, response, request.method, segments[1], segments[2]);
      return;
    }

    if (request.method === 'GET' && route === 'status-channel') {
      const session = this.requireSuperAdmin(request);
      sendJson(response, 200, await this.orchestrator.superStatusChannel(superActor(session)));
      return;
    }

    if (request.method === 'PUT' && route === 'status-channel') {
      await this.superSetStatusChannel(request, response);
      return;
    }

    if (request.method === 'POST' && route === 'status-channel/test') {
      await this.superMutate(request, response, {action: 'super.status_channel.test'}, async actor => ({
        statusCode: 200,
        body: await this.orchestrator.superTestStatusChannel(actor),
      }));
      return;
    }

    if (request.method === 'GET' && segments.length === 3 && segments[0] === 'workers' && segments[2] === 'logs') {
      this.requireSuperAdmin(request);
      if (!LOG_SOURCE.test(segments[1])) {
        throw new HttpError(400, 'worker id must be muse-NN or orchestrator');
      }

      sendJson(response, 200, await this.orchestrator.superWorkerLogs(segments[1], parseLogLimit(request.url)));
      return;
    }

    this.requireSuperAdmin(request);
    sendJson(response, 404, {error: 'not found'});
  }

  /** Bots that can be invited (dashboard "Add the bots" card). */
  private async inviteBots() {
    const {workers} = await this.orchestrator.workers();
    return workers
      .filter(worker => WORKER_ID.test(worker.workerId))
      .map(worker => {
        const bot = worker.ok ? worker.value?.bot ?? null : null;
        return {
          workerId: worker.workerId,
          ready: worker.ok && worker.value?.discordReady === true,
          bot: bot ? {id: bot.id, username: bot.username} : null,
        };
      });
  }

  /**
   * Super-admin mutations: session, super admin, Origin + CSRF, then the shared
   * mutation budget. Every attempt by an authenticated user is audited like guild mutations.
   */
  private async superMutate(
    request: IncomingMessage,
    response: ServerResponse,
    audit: MutationAudit,
    execute: (actor: SuperActor) => Promise<MutationResult>,
  ): Promise<void> {
    const session = this.auth.currentSession(request);
    if (!session) {
      throw unauthorized();
    }

    let outcome = 'failed';
    try {
      this.assertSuperAdmin(session);
      this.auth.assertCsrf(request, session);
      this.auth.assertMutationAllowed(session);
      const result = await execute(superActor(session));
      sendJson(response, result.statusCode, result.body);
      outcome = 'ok';
    } catch (error: unknown) {
      outcome = error instanceof HttpError ? `rejected_${error.statusCode}` : 'failed';
      throw error;
    } finally {
      auditMutation(session, audit, outcome);
    }
  }

  /**
   * Super-admin mutation whose JSON object body is validated by the orchestrator (plans,
   * coupons). A DELETE carries no body.
   */
  private async superPassThrough(
    request: IncomingMessage,
    response: ServerResponse,
    audit: MutationAudit,
    execute: (body: Record<string, unknown>, actor: SuperActor) => Promise<unknown>,
    statusCode = 200,
  ): Promise<void> {
    await this.superMutate(request, response, audit, async actor => {
      let body: Record<string, unknown> = {};
      if (request.method !== 'DELETE') {
        const input = await readJsonBody(request);
        if (typeof input !== 'object' || input === null || Array.isArray(input)) {
          throw new HttpError(400, 'request body must be an object');
        }

        body = input as Record<string, unknown>;
      }

      return {statusCode, body: await execute(body, actor)};
    });
  }

  private async superLeave(request: IncomingMessage, response: ServerResponse, guildId: string): Promise<void> {
    const audit: MutationAudit = {action: 'super.guild.leave', guildId: SNOWFLAKE.test(guildId) ? guildId : undefined};
    await this.superMutate(request, response, audit, async actor => {
      if (!SNOWFLAKE.test(guildId)) {
        throw new HttpError(400, 'invalid Discord server id');
      }

      const input = await readJsonBody(request);
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new HttpError(400, 'request body must be an object');
      }

      const {workerIds} = input as {workerIds?: unknown};
      if (workerIds !== undefined
        && (!Array.isArray(workerIds)
          || workerIds.length > MAX_LEAVE_WORKERS
          || workerIds.some(workerId => typeof workerId !== 'string' || !WORKER_ID.test(workerId)))) {
        throw new HttpError(400, 'workerIds must be an array of worker ids');
      }

      const selected = workerIds === undefined ? undefined : [...new Set(workerIds as string[])];
      audit.workerIds = selected;

      return {
        statusCode: 200,
        body: await this.orchestrator.superLeaveGuild(guildId, selected === undefined ? {} : {workerIds: selected}, actor),
      };
    });
  }

  private async superBlock(
    request: IncomingMessage,
    response: ServerResponse,
    method: 'PUT' | 'DELETE',
    kind: string,
    subjectId: string,
  ): Promise<void> {
    const audit: MutationAudit = {action: method === 'PUT' ? 'super.block.put' : 'super.block.delete'};
    await this.superMutate(request, response, audit, async actor => {
      if (kind !== 'GUILD' && kind !== 'USER') {
        throw new HttpError(400, 'block kind must be GUILD or USER');
      }

      if (!SNOWFLAKE.test(subjectId)) {
        throw new HttpError(400, 'invalid Discord id');
      }

      audit.subjectKind = kind;
      audit.subjectId = subjectId;
      if (kind === 'GUILD') {
        audit.guildId = subjectId;
      }

      if (method === 'DELETE') {
        return {
          statusCode: 200,
          body: await this.orchestrator.superDeleteBlock(kind, subjectId, actor),
        };
      }

      const reason = await readBlockReason(request);
      const body = await this.orchestrator.superPutBlock(kind, subjectId, reason === undefined ? {} : {reason}, actor);
      // The super admin is never blocked at login, so their own sessions stay.
      if (kind === 'USER' && subjectId !== actor.userId) {
        this.auth.endUserSessions(subjectId);
      }

      return {statusCode: 200, body};
    });
  }

  private async superSetStatusChannel(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const audit: MutationAudit = {action: 'super.status_channel.put'};
    await this.superMutate(request, response, audit, async actor => {
      const input = await readJsonBody(request);
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new HttpError(400, 'request body must be an object');
      }

      const {guildId, channelId, mentionRoleIds} = input as {guildId?: unknown; channelId?: unknown; mentionRoleIds?: unknown};
      if (channelId !== null && (typeof channelId !== 'string' || !SNOWFLAKE.test(channelId))) {
        throw new HttpError(400, 'channelId must be a Discord channel id or null');
      }

      const body: StatusChannelUpdate = {channelId};
      if (channelId !== null) {
        if (typeof guildId !== 'string' || !SNOWFLAKE.test(guildId)) {
          throw new HttpError(400, 'guildId must be the Discord server id of the channel');
        }

        body.guildId = guildId;
      }

      if (mentionRoleIds !== undefined) {
        if (!Array.isArray(mentionRoleIds)
          || mentionRoleIds.some(roleId => typeof roleId !== 'string' || !SNOWFLAKE.test(roleId))) {
          throw new HttpError(400, 'mentionRoleIds must be an array of Discord role ids');
        }

        const roles = [...new Set(mentionRoleIds as string[])];
        if (roles.length > MAX_MENTION_ROLES) {
          throw new HttpError(400, `mentionRoleIds must contain at most ${MAX_MENTION_ROLES} role ids`);
        }

        body.mentionRoleIds = roles;
      }

      audit.subjectId = channelId ?? undefined;
      return {
        statusCode: 200,
        body: await this.orchestrator.superSetStatusChannel(body, actor),
      };
    });
  }

  private async assertGuildAccess(session: DashboardSession, guildId: string, forceRefresh: boolean) {
    const guilds = await this.auth.manageableGuilds(session, forceRefresh);
    const guild = guilds.find(candidate => candidate.id === guildId);
    if (!guild) {
      throw new HttpError(403, 'you cannot manage this Discord server');
    }

    const orchestratorGuilds = await this.orchestrator.guilds();
    if (!orchestratorGuilds.guilds.some(candidate => candidate.id === guildId)) {
      throw new HttpError(404, 'Muse is not available in this Discord server');
    }

    return guild;
  }

  /**
   * Runs a mutation with checks ordered cheapest-first: session, Origin + CSRF,
   * mutation rate budget, then a forced Discord permission refresh. Every attempt by
   * an authenticated user is written to stdout as a structured audit line.
   */
  private async mutate(
    request: IncomingMessage,
    response: ServerResponse,
    audit: GuildMutationAudit,
    execute: (entry: GuildMutationAudit) => Promise<MutationResult>,
  ): Promise<void> {
    const session = this.auth.requireSession(request);
    let outcome = 'failed';

    try {
      this.auth.assertCsrf(request, session);
      this.auth.assertMutationAllowed(session);
      await this.assertGuildAccess(session, audit.guildId, true);
      const result = await execute(audit);
      sendJson(response, result.statusCode, result.body);
      outcome = 'ok';
    } catch (error: unknown) {
      outcome = error instanceof HttpError ? `rejected_${error.statusCode}` : 'failed';
      throw error;
    } finally {
      auditMutation(session, audit, outcome);
    }
  }

  private async guildResponse(request: IncomingMessage, response: ServerResponse, guildId: string): Promise<void> {
    const session = this.auth.requireSession(request);
    const guild = await this.assertGuildAccess(session, guildId, false);
    const details = await this.orchestrator.guildWorkers(guildId);

    sendJson(response, 200, {
      guild: {
        id: guild.id,
        name: guild.name,
        iconUrl: guildIconUrl(guild.id, guild.icon),
      },
      ...details,
      workers: details.workers.map(worker => scopeWorkerToGuild(worker, guildId)),
    });
  }

  /** One budget per signed-in session; anonymous callers share one per socket address (forwarded headers are not trusted). */
  private rateLimitKey(request: IncomingMessage): string {
    const session = this.auth.currentSession(request);
    return session ? `session:${session.id}` : `address:${this.clientAddress(request)}`;
  }

  /**
   * Behind Muse's own edge proxy (`MUSE_DASHBOARD_TRUST_PROXY=true`, production) every request comes
   * from the edge container, which overwrites X-Forwarded-For: its last entry is the address the
   * public proxy saw. Without the flag the header is never trusted.
   */
  private clientAddress(request: IncomingMessage): string {
    const header = request.headers['x-forwarded-for'];
    if (process.env.MUSE_DASHBOARD_TRUST_PROXY === 'true' && typeof header === 'string' && header.length <= 512) {
      const last = header.split(',').at(-1)?.trim();
      if (last && /^[\d.:a-f]{2,45}$/iu.test(last)) {
        return last;
      }
    }

    return request.socket.remoteAddress ?? 'unknown';
  }

  /**
   * Server data export (Sentinel: GET /api/guilds/:id/export). Same access check as the guild view
   * (Manage Server); the download carries no tokens, plan notes or coupons.
   */
  private async exportGuild(request: IncomingMessage, response: ServerResponse, guildId: string): Promise<void> {
    const session = this.auth.requireSession(request);
    const audit: GuildMutationAudit = {action: 'guild.export', guildId};
    let outcome = 'failed';

    try {
      const guild = await this.assertGuildAccess(session, guildId, false);
      const exported = await this.orchestrator.guildExport(guildId);
      const exportedAt = new Date().toISOString();
      sendJson(response, 200, {
        exportedAt,
        guild: {id: guild.id, name: guild.name},
        ...exported,
      }, {
        'content-disposition': `attachment; filename="muse-${guild.id}-${exportedAt.slice(0, 10)}.json"`,
      });
      outcome = 'ok';
    } catch (error: unknown) {
      outcome = error instanceof HttpError ? `rejected_${error.statusCode}` : 'failed';
      throw error;
    } finally {
      auditMutation(session, audit, outcome);
    }
  }

  /**
   * Server admin privacy action (Sentinel: DELETE /api/guilds/:id/privacy/user/:userId): removes
   * one user's saved favorites from this server on every bot present in it.
   */
  private async deleteGuildUserData(request: IncomingMessage, response: ServerResponse, guildId: string, userId: string): Promise<void> {
    await this.mutate(request, response, {action: 'privacy.user.delete', guildId, subjectKind: 'USER', subjectId: userId}, async () => {
      if (!SNOWFLAKE.test(userId)) {
        throw new HttpError(400, 'invalid Discord user id');
      }

      return {
        statusCode: 200,
        body: await this.orchestrator.deleteGuildUserData(guildId, userId),
      };
    });
  }

  /** Self-service privacy action: the signed-in user's saved favorites removed on every bot, in every server. */
  private async deleteOwnData(request: IncomingMessage, response: ServerResponse): Promise<void> {
    await this.accountMutate(request, response, {action: 'me.data.delete'}, async session => ({
      statusCode: 200,
      body: await this.orchestrator.deleteUserData(session.user.id),
    }));
  }

  /**
   * Mutation of the signed-in user's own data: session, Origin + CSRF and the mutation budget, then
   * the action, audited like the guild mutations. No server access check (the data is the user's).
   */
  private async accountMutate(
    request: IncomingMessage,
    response: ServerResponse,
    audit: MutationAudit,
    execute: (session: DashboardSession) => Promise<MutationResult>,
  ): Promise<void> {
    const session = this.auth.currentSession(request);
    if (!session) {
      throw unauthorized();
    }

    let outcome = 'failed';
    try {
      this.auth.assertCsrf(request, session);
      this.auth.assertMutationAllowed(session);
      const result = await execute(session);
      sendJson(response, result.statusCode, result.body);
      outcome = 'ok';
    } catch (error: unknown) {
      outcome = error instanceof HttpError ? `rejected_${error.statusCode}` : 'failed';
      throw error;
    } finally {
      auditMutation(session, audit, outcome);
    }
  }

  private async createGroup(request: IncomingMessage, response: ServerResponse, guildId: string): Promise<void> {
    await this.mutate(request, response, {action: 'group.create', guildId}, async audit => {
      const input = await readJsonBody(request);
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new HttpError(400, 'group body must be an object');
      }

      const body = input as {name?: unknown; workerIds?: unknown};
      if (typeof body.name !== 'string'
        || !Array.isArray(body.workerIds)
        || body.workerIds.some(workerId => typeof workerId !== 'string')) {
        throw new HttpError(400, 'group requires a name and workerIds string array');
      }

      const workerIds = body.workerIds as string[];
      audit.workerIds = workerIds;

      return {
        statusCode: 201,
        body: await this.orchestrator.createGuildGroup(guildId, {
          name: body.name,
          workerIds,
        }),
      };
    });
  }

  private async updateGroup(
    request: IncomingMessage,
    response: ServerResponse,
    guildId: string,
    groupId: string,
  ): Promise<void> {
    await this.mutate(request, response, {action: 'group.update', guildId, groupId}, async audit => {
      const input = await readJsonBody(request);
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new HttpError(400, 'group body must be an object');
      }

      const body = input as {name?: unknown; workerIds?: unknown};
      if (body.name !== undefined && typeof body.name !== 'string') {
        throw new HttpError(400, 'group name must be a string');
      }

      if (body.workerIds !== undefined
        && (!Array.isArray(body.workerIds)
          || body.workerIds.some(workerId => typeof workerId !== 'string'))) {
        throw new HttpError(400, 'workerIds must be a string array');
      }

      const workerIds = body.workerIds as string[] | undefined;
      audit.workerIds = workerIds;

      return {
        statusCode: 200,
        body: await this.orchestrator.updateGuildGroup(guildId, groupId, {
          ...(body.name === undefined ? {} : {name: body.name}),
          ...(workerIds === undefined ? {} : {workerIds}),
        }),
      };
    });
  }

  /** Brand plan: one bot's nickname and/or banner; the orchestrator checks the plan. */
  private async updateBranding(request: IncomingMessage, response: ServerResponse, guildId: string): Promise<void> {
    await this.mutate(request, response, {action: 'branding.update', guildId}, async audit => {
      const input = await readJsonBody(request, MAX_BRANDING_BODY_BYTES);
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new HttpError(400, 'branding body must be an object');
      }

      const body = input as {workerId?: unknown; nickname?: unknown; banner?: unknown};
      if (typeof body.workerId !== 'string' || !WORKER_ID.test(body.workerId)) {
        throw new HttpError(400, 'workerId must be a bot id');
      }

      // Same rules as the worker: the browser gets a clear 400 before any upstream call.
      const profile = sanitizeBrandingProfile({nick: body.nickname, banner: body.banner});
      audit.workerIds = [body.workerId];
      return {
        statusCode: 200,
        body: await this.orchestrator.setGuildBranding(guildId, {
          workerId: body.workerId,
          ...(profile.nick === undefined ? {} : {nickname: profile.nick}),
          ...(profile.banner === undefined ? {} : {banner: profile.banner}),
        }),
      };
    });
  }

  private async deleteGroup(
    request: IncomingMessage,
    response: ServerResponse,
    guildId: string,
    groupId: string,
  ): Promise<void> {
    await this.mutate(request, response, {action: 'group.delete', guildId, groupId}, async () => ({
      statusCode: 200,
      body: await this.orchestrator.deleteGuildGroup(guildId, groupId),
    }));
  }

  private async updateGuild(request: IncomingMessage, response: ServerResponse, guildId: string): Promise<void> {
    await this.mutate(request, response, {action: 'settings.update', guildId}, async audit => {
      const input = await readJsonBody(request);
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new HttpError(400, 'request body must be an object');
      }

      const candidate = input as {workerIds?: unknown; settings?: unknown};
      if (candidate.workerIds !== undefined
        && (!Array.isArray(candidate.workerIds)
          || candidate.workerIds.some(workerId => typeof workerId !== 'string'))) {
        throw new HttpError(400, 'workerIds must be an array of strings');
      }

      if (typeof candidate.settings !== 'object' || candidate.settings === null || Array.isArray(candidate.settings)) {
        throw new HttpError(400, 'settings must be an object');
      }

      const workerIds = candidate.workerIds as string[] | undefined;
      audit.workerIds = workerIds;

      const body: GuildSettingsUpdate = {
        ...(workerIds === undefined ? {} : {workerIds}),
        settings: candidate.settings as Record<string, unknown>,
      };

      return {
        statusCode: 200,
        body: await this.orchestrator.updateGuildSettings(guildId, body),
      };
    });
  }
}
