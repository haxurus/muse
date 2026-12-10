import {createHash} from 'node:crypto';

/**
 * Owner, contact and tax data of the public pages, read from one public JSON file that the
 * owner keeps for all their sites (`MUSE_LEGAL_DATA_URL`, default https://haxurus.com/piva.json).
 *
 * The dashboard reads it server side, so visitors never contact another domain and the CSP stays
 * as it is. It is cached for an hour; a missing or invalid file keeps the last good copy, and
 * before the first good read the pages use FALLBACK_LEGAL_DATA. `brand` is the public identity
 * (footer, contacts); `owner.legalName` and `privacy.email` only appear in the legal pages.
 */

export const DEFAULT_LEGAL_DATA_URL = 'https://haxurus.com/piva.json';
export const LEGAL_DATA_TTL_MS = 60 * 60 * 1000;
/** After a failed read the next attempt waits less than the full hour. */
export const LEGAL_DATA_RETRY_MS = 10 * 60 * 1000;
export const LEGAL_DATA_TIMEOUT_MS = 4000;
export const MAX_LEGAL_DATA_BYTES = 16 * 1024;

export type PostalAddress = {
  street: string;
  postalCode: string;
  city: string;
  province: string | null;
  country: string;
};

export type LegalData = {
  updatedAt: string;
  brand: {name: string; website: string | null; contactEmail: string | null; discord: string | null; github: string | null};
  owner: {legalName: string; pec: string | null; address: PostalAddress | null} | null;
  tax: {vatNumber: string | null};
  privacy: {email: string} | null;
};

/**
 * What the site showed before the file existed: the public nickname and GitHub only. Personal
 * data stays out of this (public) repository, so until the first good read the legal pages name
 * no data controller and point to the contacts instead.
 */
export const FALLBACK_LEGAL_DATA: LegalData = {
  updatedAt: '2026-12-10',
  brand: {name: 'Haxurus', website: null, contactEmail: null, discord: null, github: 'https://github.com/haxurus'},
  owner: null,
  tax: {vatNumber: null},
  privacy: null,
};

const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const VAT = /^[A-Z]{0,2}[\dA-Z]{8,13}$/u;

class InvalidLegalData extends Error {}

const fail = (field: string): never => {
  throw new InvalidLegalData(`${field} is not valid`);
};

const object = (value: unknown, field: string): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : fail(field);

/** A trimmed, single-line string of 1..max characters, or null when allowed. */
const text = (value: unknown, field: string, max: number, nullable = true): string | null => {
  if (value === null && nullable) {
    return null;
  }

  if (typeof value !== 'string') {
    return fail(field);
  }

  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max && !/\p{Cc}/u.test(trimmed) ? trimmed : fail(field);
};

const required = (value: unknown, field: string, max: number): string => text(value, field, max, false)!;

const email = (value: unknown, field: string, nullable = true): string | null => {
  const parsed = text(value, field, 200, nullable);
  return parsed === null || EMAIL.test(parsed) ? parsed : fail(field);
};

const httpsUrl = (value: unknown, field: string): string | null => {
  const parsed = text(value, field, 200);
  if (parsed === null) {
    return null;
  }

  try {
    const url = new URL(parsed);
    return url.protocol === 'https:' && !url.username && !url.password ? parsed : fail(field);
  } catch {
    return fail(field);
  }
};

const address = (value: unknown): PostalAddress | null => {
  if (value === null) {
    return null;
  }

  const raw = object(value, 'owner.address');
  return {
    street: required(raw.street, 'owner.address.street', 120),
    postalCode: required(raw.postalCode, 'owner.address.postalCode', 16),
    city: required(raw.city, 'owner.address.city', 80),
    province: text(raw.province ?? null, 'owner.address.province', 40),
    country: required(raw.country, 'owner.address.country', 60),
  };
};

/**
 * Validates the file (schemaVersion 1) and keeps only the fields the site shows. Throws on any
 * invalid field: a half-valid file is never mixed with the last good copy.
 */
export const parseLegalData = (raw: unknown): LegalData => {
  const root = object(raw, 'file');
  if (root.schemaVersion !== 1) {
    fail('schemaVersion');
  }

  const updatedAt = required(root.updatedAt, 'updatedAt', 10);
  if (!DATE.test(updatedAt) || Number.isNaN(Date.parse(updatedAt))) {
    fail('updatedAt');
  }

  const brand = object(root.brand, 'brand');
  const owner = object(root.owner, 'owner');
  const tax = object(root.tax ?? {}, 'tax');
  const privacy = object(root.privacy, 'privacy');
  if (privacy.controller !== 'owner') {
    fail('privacy.controller');
  }

  const vatNumber = text(tax.vatNumber ?? null, 'tax.vatNumber', 16);
  if (vatNumber !== null && !VAT.test(vatNumber.replace(/\s/gu, ''))) {
    fail('tax.vatNumber');
  }

  const discord = text(brand.discord ?? null, 'brand.discord', 200);
  if (discord?.includes('://') && !discord.startsWith('https://')) {
    fail('brand.discord');
  }

  return {
    updatedAt,
    brand: {
      name: required(brand.name, 'brand.name', 60),
      website: httpsUrl(brand.website ?? null, 'brand.website'),
      contactEmail: email(brand.contactEmail ?? null, 'brand.contactEmail'),
      discord,
      github: httpsUrl(brand.github ?? null, 'brand.github'),
    },
    owner: {
      legalName: required(owner.legalName, 'owner.legalName', 120),
      pec: email(owner.pec ?? null, 'owner.pec'),
      address: address(owner.address ?? null),
    },
    tax: {vatNumber},
    privacy: {email: email(privacy.email, 'privacy.email', false)!},
  };
};

/** Parses the bytes of a response: JSON, at most MAX_LEGAL_DATA_BYTES, then parseLegalData. */
export const parseLegalDataBytes = (bytes: Uint8Array): LegalData => {
  if (bytes.byteLength > MAX_LEGAL_DATA_BYTES) {
    throw new InvalidLegalData('file is larger than 16 KB');
  }

  return parseLegalData(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)));
};

/** Stable fingerprint of the data controller named in the legal pages (see legal-pages.ts). */
export const controllerFingerprint = (data: LegalData): string | null =>
  data.owner && data.privacy
    ? createHash('sha256').update(`${data.owner.legalName}\n${data.privacy.email}`).digest('hex')
    : null;

/** Validates MUSE_LEGAL_DATA_URL: unset means the default, empty disables reading. */
export const parseLegalDataUrl = (value: string | undefined): string | null => {
  if (value === undefined) {
    return DEFAULT_LEGAL_DATA_URL;
  }

  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }

  const url = new URL(trimmed);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('MUSE_LEGAL_DATA_URL must be an https URL or empty');
  }

  return url.toString();
};

type Fetch = typeof fetch;

/** Reads at most MAX_LEGAL_DATA_BYTES + 1 bytes, so an oversized body is cut short and rejected. */
const readCapped = async (response: Response): Promise<Uint8Array> => {
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_LEGAL_DATA_BYTES) {
    await response.body?.cancel();
    throw new InvalidLegalData('file is larger than 16 KB');
  }

  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  if (!reader) {
    return new Uint8Array();
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }

    size += chunk.value.byteLength;
    chunks.push(chunk.value);
    if (size > MAX_LEGAL_DATA_BYTES) {
      // eslint-disable-next-line no-await-in-loop
      await reader.cancel();
      break;
    }
  }

  return Buffer.concat(chunks);
};

/**
 * Cached reader of the legal data. `current()` never waits for the network: it returns the last
 * good copy (or the fallback) and, when the copy is stale, starts one background refresh.
 */
export class LegalDataSource {
  private data: LegalData = FALLBACK_LEGAL_DATA;
  private nextAttemptAt = 0;
  private inFlight?: Promise<void>;
  private readonly listeners: Array<(data: LegalData) => void> = [];

  constructor(
    private readonly url: string | null,
    private readonly fetchImpl: Fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  current(): LegalData {
    if (this.url !== null && this.now() >= this.nextAttemptAt) {
      void this.refresh();
    }

    return this.data;
  }

  /** Called after every good read, with the current data (the same object while the file is unchanged). */
  onLoad(listener: (data: LegalData) => void): void {
    this.listeners.push(listener);
  }

  /** One read of the file; concurrent callers share it. Failures keep the current data. */
  async refresh(): Promise<void> {
    if (this.url === null) {
      return;
    }

    this.inFlight ??= this.load(this.url).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async load(url: string): Promise<void> {
    this.nextAttemptAt = this.now() + LEGAL_DATA_RETRY_MS;
    try {
      const response = await this.fetchImpl(url, {
        signal: AbortSignal.timeout(LEGAL_DATA_TIMEOUT_MS),
        headers: {accept: 'application/json'},
      });
      // A redirect may not leave https (response.url is empty only for synthetic responses).
      if (!response.ok || (response.url !== '' && !response.url.startsWith('https://'))) {
        await response.body?.cancel();
        throw new InvalidLegalData(`HTTP ${response.status}`);
      }

      const data = parseLegalDataBytes(await readCapped(response));
      // An unchanged file keeps the same object, so pages rendered from it are reused.
      if (JSON.stringify(data) !== JSON.stringify(this.data)) {
        this.data = data;
      }

      this.nextAttemptAt = this.now() + LEGAL_DATA_TTL_MS;
      for (const listener of this.listeners) {
        listener(this.data);
      }
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`Legal data not updated from ${url} (${reason}); keeping the last good copy.`);
    }
  }
}
