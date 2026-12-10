import {LegalDataSource} from '../src/dashboard/legal-data.js';

/** A complete legal data file (schemaVersion 1) with fictitious values. */
export const legalFile = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schemaVersion: 1,
  updatedAt: '2026-12-20',
  brand: {name: 'Example', website: 'https://example.test', contactEmail: 'muse@example.test', discord: null, github: 'https://github.com/example'},
  owner: {legalName: 'Mario Rossi', email: 'mario@example.test', pec: null, address: null},
  tax: {vatNumber: null, regime: null, rea: null, invoiceNote: null},
  privacy: {controller: 'owner', email: 'privacy@example.test'},
  ...overrides,
});

/** A source that has already read `file` once, so pages render it without touching the network. */
export const loadedLegalData = async (file: unknown = legalFile()): Promise<LegalDataSource> => {
  const source = new LegalDataSource('https://legal.example.test/piva.json', async () => new Response(JSON.stringify(file)));
  await source.refresh();
  return source;
};
