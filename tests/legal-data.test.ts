import {readFile} from 'node:fs/promises';
import {afterEach, describe, expect, it, vi} from 'vitest';
import DashboardAuth from '../src/dashboard/auth.js';
import type {DashboardConfig} from '../src/dashboard/config.js';
import type DiscordOAuthClient from '../src/dashboard/discord-oauth.js';
import type OrchestratorClient from '../src/dashboard/orchestrator-client.js';
import DashboardServer from '../src/dashboard/server.js';
import SessionStore from '../src/dashboard/session-store.js';
import {renderPage} from '../src/dashboard/i18n.js';
import {
  FALLBACK_LEGAL_DATA,
  LEGAL_DATA_TTL_MS,
  LegalDataSource,
  MAX_LEGAL_DATA_BYTES,
  controllerFingerprint,
  parseLegalData,
  parseLegalDataBytes,
  parseLegalDataUrl,
} from '../src/dashboard/legal-data.js';
import {LEGAL_DOCS, footerMarkup, legalPageMarkup, legalUpdatedAt} from '../src/dashboard/legal-pages.js';
import {legalFile} from './legal-fixture.js';

const complete = legalFile({
  owner: {
    legalName: 'Mario Rossi',
    email: 'mario@example.test',
    pec: 'mario@pec.example.test',
    address: {street: 'Via Roma 1', postalCode: '00100', city: 'Roma', province: 'RM', country: 'Italia'},
  },
  tax: {vatNumber: '01234567890', regime: 'forfettario', rea: null, invoiceNote: null},
});

const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

describe('legal data validation', () => {
  it('accepts a complete file and keeps only the fields the site shows', () => {
    const data = parseLegalData(complete);
    expect(data.brand).toEqual({name: 'Example', website: 'https://example.test', contactEmail: 'muse@example.test', discord: null, github: 'https://github.com/example'});
    expect(data.owner).toEqual({
      legalName: 'Mario Rossi',
      pec: 'mario@pec.example.test',
      address: {street: 'Via Roma 1', postalCode: '00100', city: 'Roma', province: 'RM', country: 'Italia'},
    });
    expect(data.tax).toEqual({vatNumber: '01234567890'});
    expect(data.privacy).toEqual({email: 'privacy@example.test'});
    // owner.email, tax.regime and the like are never shown, so they are not kept.
    expect(JSON.stringify(data)).not.toContain('mario@example.test');
    expect(JSON.stringify(data)).not.toContain('forfettario');
  });

  it('accepts null optional fields and hides their rows instead of showing placeholders', () => {
    const data = parseLegalData(legalFile());
    expect(data.owner).toEqual({legalName: 'Mario Rossi', pec: null, address: null});
    expect(data.tax.vatNumber).toBeNull();
    for (const locale of ['it', 'en'] as const) {
      const footer = footerMarkup(data, locale);
      const page = legalPageMarkup('legal', data, locale).legalBody;
      for (const html of [footer, page]) {
        expect(html).not.toMatch(/P\.IVA|VAT no\.|PEC|Indirizzo|Address|N\/D|null/u);
      }
    }
  });

  it('shows VAT number, address and PEC when the file has them', () => {
    const data = parseLegalData(complete);
    const footer = footerMarkup(data, 'it');
    expect(footer).toContain('P.IVA 01234567890');
    expect(footer).toContain('Via Roma 1, 00100 Roma (RM), Italia');
    expect(footer).toContain('href="mailto:mario@pec.example.test"');
    expect(legalPageMarkup('legal', data, 'en').legalBody).toContain('VAT no.: 01234567890');
  });

  it('keeps the public identity and the legal owner apart', () => {
    const data = parseLegalData(legalFile());
    const footer = footerMarkup(data, 'it');
    expect(footer).toContain('>Example</a>');
    expect(footer).not.toContain('Mario Rossi');
    const privacy = legalPageMarkup('privacy', data, 'it').legalBody;
    expect(privacy).toContain('<strong>Mario Rossi</strong>');
    expect(privacy).toContain('href="mailto:privacy@example.test"');
    expect(privacy).not.toContain('Example');
    expect(privacy).not.toContain('muse@example.test');
  });

  it('rejects malformed files', () => {
    const invalid: unknown[] = [
      null,
      [],
      legalFile({schemaVersion: 2}),
      legalFile({updatedAt: '10/12/2026'}),
      legalFile({brand: {name: '', website: null, contactEmail: null, discord: null, github: null}}),
      legalFile({brand: {name: 'Example', website: 'http://example.test', contactEmail: null, discord: null, github: null}}),
      legalFile({brand: {name: 'Example', website: null, contactEmail: 'not-an-email', discord: null, github: null}}),
      legalFile({owner: {legalName: null, email: null, pec: null, address: null}}),
      legalFile({owner: {legalName: 'x'.repeat(121), email: null, pec: null, address: null}}),
      legalFile({owner: {legalName: 'Mario Rossi', email: null, pec: null, address: {street: 'Via Roma 1'}}}),
      legalFile({tax: {vatNumber: '<script>'}}),
      legalFile({privacy: {controller: 'brand', email: 'privacy@example.test'}}),
      legalFile({privacy: {controller: 'owner', email: null}}),
    ];
    for (const file of invalid) {
      expect(() => parseLegalData(file), JSON.stringify(file)).toThrow();
    }

    expect(() => parseLegalDataBytes(new TextEncoder().encode('{"schemaVersion": 1,'))).toThrow();
    expect(() => parseLegalDataBytes(new Uint8Array(MAX_LEGAL_DATA_BYTES + 1))).toThrow('16 KB');
  });

  it('reads the URL setting: default, empty to disable, https only', () => {
    expect(parseLegalDataUrl(undefined)).toBe('https://haxurus.com/piva.json');
    expect(parseLegalDataUrl('  ')).toBeNull();
    expect(parseLegalDataUrl('https://example.test/data.json')).toBe('https://example.test/data.json');
    expect(() => parseLegalDataUrl('http://example.test/data.json')).toThrow();
  });
});

describe('legal data source', () => {
  it('caches for an hour and keeps the last good copy when the file breaks', async () => {
    let now = 0;
    const responses = [
      new Response(JSON.stringify(legalFile())),
      new Response('not json'),
      new Response('', {status: 404}),
    ];
    const fetchMock = vi.fn(async () => responses.shift()!);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const source = new LegalDataSource('https://legal.example.test/piva.json', fetchMock, () => now);

    expect(source.current()).toBe(FALLBACK_LEGAL_DATA);
    await source.refresh();
    const good = source.current();
    expect(good.owner?.legalName).toBe('Mario Rossi');
    expect(fetchMock).toHaveBeenCalledOnce();

    now = LEGAL_DATA_TTL_MS - 1;
    source.current();
    expect(fetchMock).toHaveBeenCalledOnce();

    now = LEGAL_DATA_TTL_MS;
    await source.refresh();
    expect(source.current()).toBe(good);
    await source.refresh();
    expect(source.current()).toBe(good);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('rejects an oversized body and never fetches when disabled', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const huge = new Response(new Uint8Array(MAX_LEGAL_DATA_BYTES * 4));
    const source = new LegalDataSource('https://legal.example.test/piva.json', async () => huge);
    await source.refresh();
    expect(source.current()).toBe(FALLBACK_LEGAL_DATA);

    const fetchMock = vi.fn();
    const disabled = new LegalDataSource(null, fetchMock);
    disabled.current();
    await disabled.refresh();
    expect(fetchMock).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps the same object while the file does not change', async () => {
    const source = new LegalDataSource('https://legal.example.test/piva.json', async () => new Response(JSON.stringify(legalFile())));
    await source.refresh();
    const first = source.current();
    await source.refresh();
    expect(source.current()).toBe(first);
  });
});

describe('legal pages', () => {
  it('moves the "last updated" date only when the data controller changes', () => {
    const data = parseLegalData(legalFile());
    const sameController = controllerFingerprint(data)!;
    for (const doc of LEGAL_DOCS) {
      expect(legalUpdatedAt(doc, data, sameController)).toBe('2026-12-10');
      expect(legalUpdatedAt(doc, FALLBACK_LEGAL_DATA)).toBe('2026-12-10');
      expect(legalUpdatedAt(doc, data)).toBe('2026-12-20');
      // A file older than the texts never moves the date back.
      expect(legalUpdatedAt(doc, {...data, updatedAt: '2026-01-01'})).toBe('2026-12-10');
    }
  });

  it('renders every legal page in both languages without template leftovers', async () => {
    const template = await readFile(new URL('../dashboard/legal.html', import.meta.url), 'utf8');
    for (const data of [FALLBACK_LEGAL_DATA, parseLegalData(complete)]) {
      for (const locale of ['it', 'en'] as const) {
        for (const doc of LEGAL_DOCS) {
          const html = renderPage(template, locale, `/${doc}`, {origin: 'https://music.example.test'}, {
            ...legalPageMarkup(doc, data, locale),
            footerLegal: footerMarkup(data, locale),
          });
          expect(html, `${doc} ${locale}`).not.toMatch(/\{\{|\}\}/u);
          expect(html).toContain('<h2>');
        }
      }
    }
  });
});

describe('contacts copied to the orchestrator', () => {
  const config: DashboardConfig = {
    host: '127.0.0.1',
    port: 0,
    publicUrl: new URL('https://music.example.test'),
    oauthRedirectUri: 'https://music.example.test/auth/discord/callback',
    discordClientId: '123456789012345678',
    discordClientSecret: 'not-a-real-secret',
    orchestratorUrl: 'http://orchestrator:3100',
    orchestratorToken: 'not-a-real-token',
    sessionTtlMs: 60_000,
    superAdminUserId: '333333333333333333',
  };
  const servers: DashboardServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(async server => server.close()));
  });

  const start = async (current: {email: string | null; discord: string | null; url: string | null}) => {
    const orchestrator = {
      publicInfo: vi.fn(async () => ({waitlistOpen: false, contacts: current, promotions: []})),
      superSetConfig: vi.fn(async () => ({})),
    };
    const legalData = new LegalDataSource('https://legal.example.test/piva.json', async () => new Response(JSON.stringify(legalFile())));
    const auth = new DashboardAuth(config, {store: new SessionStore(60_000), discord: {} as DiscordOAuthClient, isUserBlocked: async () => false});
    const server = new DashboardServer(config, {auth, orchestrator: orchestrator as unknown as OrchestratorClient, legalData});
    servers.push(server);
    await server.start();
    await legalData.refresh();
    return orchestrator;
  };

  it('copies the brand contacts when the orchestrator has different ones', async () => {
    const orchestrator = await start({email: 'old@example.test', discord: null, url: null});
    await vi.waitFor(() => {
      expect(orchestrator.superSetConfig).toHaveBeenCalledWith(
        {contactEmail: 'muse@example.test', contactDiscord: '', contactUrl: 'https://example.test'},
        {userId: '333333333333333333', username: 'piva.json'},
      );
    });
  });

  it('writes nothing when they already match', async () => {
    const orchestrator = await start({email: 'muse@example.test', discord: null, url: 'https://example.test'});
    await vi.waitFor(() => {
      expect(orchestrator.publicInfo).toHaveBeenCalled();
    });
    await new Promise(resolve => {
      setTimeout(resolve, 20);
    });
    expect(orchestrator.superSetConfig).not.toHaveBeenCalled();
  });
});
