import {escapeHtml, localizedPath, type Locale} from './i18n.js';
import {controllerFingerprint, type LegalData, type PostalAddress} from './legal-data.js';

/**
 * Privacy policy (with the cookie policy), terms and legal notes, plus the footer line, built
 * from the legal data (legal-data.ts). The public identity (`brand`) and the legal owner never
 * mix: the footer and the contacts name the brand, the legal pages name the owner. VAT number,
 * address and PEC appear only when the file has them.
 */

export const LEGAL_DOCS = ['privacy', 'terms', 'legal'] as const;
export type LegalDoc = typeof LEGAL_DOCS[number];

export const isLegalDoc = (value: unknown): value is LegalDoc =>
  typeof value === 'string' && (LEGAL_DOCS as readonly string[]).includes(value);

/** Date of the last change to the texts below. Update it, and TEXTS_CONTROLLER, when editing them. */
const TEXTS_UPDATED_AT: Record<LegalDoc, string> = {privacy: '2026-12-10', terms: '2026-12-10', legal: '2026-12-10'};
/** Fingerprint (controllerFingerprint) of the data controller named when the texts were dated. */
const TEXTS_CONTROLLER = 'd34f38d7c0e0dfcf0b1430b3a6df5ac124d506d2bdcc01dbca9041fb1bf43b21';

/**
 * "Last updated" of a legal page: the date of its text, or the file's updatedAt when the file
 * names a different data controller than the one the text was dated with.
 */
export const legalUpdatedAt = (doc: LegalDoc, data: LegalData, textsController = TEXTS_CONTROLLER): string => {
  const fingerprint = controllerFingerprint(data);
  return fingerprint !== null && fingerprint !== textsController && data.updatedAt > TEXTS_UPDATED_AT[doc]
    ? data.updatedAt
    : TEXTS_UPDATED_AT[doc];
};

const INTL: Record<Locale, string> = {it: 'it-IT', en: 'en-IE'};

const formatDay = (day: string, locale: Locale): string =>
  new Intl.DateTimeFormat(INTL[locale], {dateStyle: 'long', timeZone: 'UTC'}).format(new Date(`${day}T00:00:00Z`));

const mailto = (address: string): string => `<a href="mailto:${escapeHtml(address)}">${escapeHtml(address)}</a>`;
const external = (href: string, label: string): string =>
  `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer noopener">${escapeHtml(label)}</a>`;

const formatAddress = (address: PostalAddress): string => [
  address.street,
  [address.postalCode, address.city, address.province ? `(${address.province})` : ''].filter(Boolean).join(' '),
  address.country,
].join(', ');

const STRINGS = {
  it: {
    titles: {privacy: 'Privacy e cookie', terms: 'Termini di servizio', legal: 'Note legali'},
    descriptions: {
      privacy: 'Quali dati tratta Muse, perché, per quanto tempo e come esercitare i tuoi diritti. Include la cookie policy.',
      terms: 'Le condizioni d\'uso dei bot e della dashboard di Muse.',
      legal: 'Titolare del sito e informazioni legali su Muse.',
    },
    kicker: 'Informazioni legali',
    updated: 'Ultimo aggiornamento: {date}',
    madeBy: 'Fatto da',
    vat: 'P.IVA',
    pec: 'PEC',
    email: 'Email',
    address: 'Indirizzo',
    noController: 'I dati del titolare non sono disponibili in questo momento. Per qualsiasi richiesta usa i contatti indicati nella pagina dei prezzi oppure apri una segnalazione su GitHub.',
  },
  en: {
    titles: {privacy: 'Privacy and cookies', terms: 'Terms of service', legal: 'Legal notice'},
    descriptions: {
      privacy: 'What data Muse processes, why, for how long and how to exercise your rights. Includes the cookie policy.',
      terms: 'The terms of use of the Muse bots and dashboard.',
      legal: 'Owner of the site and legal information about Muse.',
    },
    kicker: 'Legal information',
    updated: 'Last updated: {date}',
    madeBy: 'Made by',
    vat: 'VAT no.',
    pec: 'PEC (certified email)',
    email: 'Email',
    address: 'Address',
    noController: 'The owner details are not available right now. For any request use the contacts on the pricing page or open an issue on GitHub.',
  },
} as const;

/** Name, privacy email and the optional address, PEC and VAT number of the owner. */
const ownerBlock = (data: LegalData, locale: Locale): string => {
  const strings = STRINGS[locale];
  if (!data.owner || !data.privacy) {
    return `<p>${escapeHtml(strings.noController)} ${external('https://github.com/haxurus/muse/issues', 'GitHub')}</p>`;
  }

  const rows = [
    `<li><strong>${escapeHtml(data.owner.legalName)}</strong></li>`,
    `<li>${escapeHtml(strings.email)}: ${mailto(data.privacy.email)}</li>`,
    ...(data.owner.pec ? [`<li>${escapeHtml(strings.pec)}: ${mailto(data.owner.pec)}</li>`] : []),
    ...(data.owner.address ? [`<li>${escapeHtml(strings.address)}: ${escapeHtml(formatAddress(data.owner.address))}</li>`] : []),
    ...(data.tax.vatNumber ? [`<li>${escapeHtml(strings.vat)}: ${escapeHtml(data.tax.vatNumber)}</li>`] : []),
  ];
  return `<ul class="legal-owner">${rows.join('')}</ul>`;
};

type Section = {heading: string; body: string[]};

const p = (text: string): string => `<p>${escapeHtml(text)}</p>`;
const ul = (items: string[]): string => `<ul>${items.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;

const privacyEmail = (data: LegalData): string => (data.privacy ? mailto(data.privacy.email) : '');

const SECTIONS: Record<Locale, Record<LegalDoc, (data: LegalData, locale: Locale) => Section[]>> = {
  it: {
    privacy: (data, locale) => [
      {heading: 'Titolare del trattamento', body: [ownerBlock(data, locale)]},
      {heading: 'Quali dati trattiamo', body: [
        p('Muse tratta solo i dati che servono a far funzionare i bot musicali e la dashboard:'),
        ul([
          'Accesso alla dashboard con Discord (permessi "identify" e "guilds"): ID, nome utente e avatar Discord, elenco dei server in cui sei e i tuoi permessi. Restano in memoria per la durata della sessione (al massimo 24 ore) e non vengono salvati su disco; all\'uscita il token di accesso viene revocato.',
          'Uso dei bot in un server: ID del server e relative impostazioni; preferiti salvati con /favorites (ID Discord dell\'autore, nome e ricerca). La coda e i brani in riproduzione restano solo in memoria.',
          'Sicurezza e accesso: quando un bot viene aggiunto a un server leggiamo dal registro di Discord chi lo ha aggiunto, per verificare che l\'installazione sia autorizzata; conserviamo le autorizzazioni, gli eventuali blocchi e il registro delle azioni amministrative (ID e nome utente di chi le esegue).',
          'Log tecnici: errori ed eventi di funzionamento, che possono contenere ID Discord. L\'indirizzo IP è usato solo in memoria per limitare le richieste eccessive.',
        ]),
      ]},
      {heading: 'Perché e su quale base', body: [
        ul([
          'Fornire il servizio che richiedi (riprodurre musica, salvare impostazioni e preferiti, gestire il server dalla dashboard): esecuzione del servizio, art. 6.1.b GDPR.',
          'Sicurezza, prevenzione degli abusi e controllo degli accessi: legittimo interesse, art. 6.1.f GDPR.',
        ]),
        p('I dati non vengono venduti né usati per pubblicità o profilazione.'),
      ]},
      {heading: 'Per quanto tempo', body: [
        ul([
          'Impostazioni e preferiti di un server: finché un bot di Muse è nel server; 30 giorni dopo l\'uscita di tutti i bot vengono cancellati.',
          'Sessione della dashboard: fino all\'uscita o alla scadenza (al massimo 24 ore).',
          'Log tecnici: sostituiti automaticamente a rotazione; quelli in memoria si perdono al riavvio.',
          'Autorizzazioni, blocchi e registro amministrativo: finché servono alla sicurezza del servizio.',
        ]),
      ]},
      {heading: 'Con chi condividiamo i dati', body: [
        p('Muse funziona dentro Discord, che tratta i tuoi dati secondo la propria informativa. Le ricerche musicali vengono inviate dal server di Muse a YouTube, Spotify e SoundCloud senza il tuo nome o ID. I dati sono conservati sul server che ospita Muse. Discord e i servizi musicali possono trattare dati anche fuori dall\'Unione europea secondo le loro informative.'),
      ]},
      {heading: 'I tuoi diritti', body: [
        p('Puoi chiedere accesso, rettifica, cancellazione, limitazione, portabilità dei dati e opporti al trattamento. Dalla dashboard puoi cancellare i tuoi dati e gli amministratori di un server possono esportarne i dati. Per ogni altra richiesta scrivi al titolare:'),
        data.privacy ? `<p>${privacyEmail(data)}</p>` : ownerBlock(data, locale),
        p('Hai anche il diritto di presentare reclamo al Garante per la protezione dei dati personali (www.garanteprivacy.it).'),
      ]},
      {heading: 'Cookie', body: [
        p('Il sito usa solo cookie tecnici, necessari al funzionamento e quindi senza bisogno di consenso. Non usa cookie analitici, di profilazione o di terze parti.'),
        ul([
          'Sessione (__Host-muse_session): mantiene l\'accesso alla dashboard; dura quanto la sessione, al massimo 24 ore.',
          'Stato del login (__Secure-muse_oauth_state): protegge l\'accesso con Discord; 10 minuti.',
          'Lingua del login (__Secure-muse_oauth_lang): ricorda la lingua durante l\'accesso con Discord; 10 minuti.',
        ]),
      ]},
    ],
    terms: (data, locale) => [
      {heading: 'Chi fornisce il servizio', body: [ownerBlock(data, locale)]},
      {heading: 'Il servizio', body: [
        p('Muse è un insieme di music bot per Discord con una dashboard web. È un fork open source (licenza MIT) di museofficial/muse. Questa istanza è ad accesso su richiesta: i bot funzionano solo nei server autorizzati.'),
      ]},
      {heading: 'Uso consentito', body: [
        ul([
          'Usa Muse nel rispetto dei Termini di servizio di Discord e delle condizioni di YouTube, Spotify e SoundCloud.',
          'Sei responsabile dei contenuti che chiedi di riprodurre e del rispetto dei diritti d\'autore.',
          'Non usare Muse per disturbare altri utenti, aggirare limiti tecnici o sovraccaricare il servizio.',
        ]),
        p('In caso di abusi possiamo bloccare un utente o un server e far uscire i bot.'),
      ]},
      {heading: 'Piani', body: [
        p('Il piano gratuito non costa nulla. I piani a pagamento si attivano su richiesta tramite i contatti della pagina dei prezzi; prezzo, durata e condizioni vengono concordati prima dell\'attivazione.'),
      ]},
      {heading: 'Disponibilità e responsabilità', body: [
        p('Il servizio è fornito così com\'è, senza garanzia di disponibilità continua: può essere sospeso per manutenzione, cambiamenti di Discord o dei servizi musicali, o cessare. Nei limiti consentiti dalla legge non rispondiamo di danni indiretti derivanti dall\'uso o dall\'impossibilità di usare il servizio.'),
      ]},
      {heading: 'Modifiche e legge applicabile', body: [
        p('Questi termini possono cambiare; la data in cima alla pagina indica l\'ultima versione. Si applica la legge italiana, fatti salvi i diritti inderogabili dei consumatori.'),
      ]},
    ],
    legal: (data, locale) => [
      {heading: 'Titolare del sito', body: [ownerBlock(data, locale)]},
      {heading: 'Software', body: [
        p('Muse è un fork open source di museofficial/muse, distribuito con licenza MIT. Il codice è pubblico su GitHub.'),
        `<p>${external('https://github.com/haxurus/muse', 'github.com/haxurus/muse')}</p>`,
      ]},
      {heading: 'Marchi', body: [
        p('Discord, YouTube, Spotify e SoundCloud sono marchi dei rispettivi titolari. Muse non è affiliato a queste aziende né approvato da esse.'),
      ]},
    ],
  },
  en: {
    privacy: (data, locale) => [
      {heading: 'Data controller', body: [ownerBlock(data, locale)]},
      {heading: 'What data we process', body: [
        p('Muse processes only the data it needs to run the music bots and the dashboard:'),
        ul([
          'Signing in to the dashboard with Discord ("identify" and "guilds" scopes): your Discord ID, username and avatar, the servers you are in and your permissions there. They stay in memory for the session (at most 24 hours) and are never written to disk; signing out revokes the access token.',
          'Using the bots in a server: the server ID and its settings; favorites saved with /favorites (the author\'s Discord ID, name and query). The queue and the tracks being played stay in memory only.',
          'Security and access: when a bot is added to a server we read from Discord\'s audit log who added it, to check that the installation is authorized; we keep the authorizations, any blocks and the log of administrative actions (ID and username of whoever performs them).',
          'Technical logs: errors and operational events, which may contain Discord IDs. Your IP address is used in memory only, to limit excessive requests.',
        ]),
      ]},
      {heading: 'Why, and on what basis', body: [
        ul([
          'Providing the service you ask for (playing music, saving settings and favorites, managing the server from the dashboard): performance of the service, Art. 6(1)(b) GDPR.',
          'Security, abuse prevention and access control: legitimate interest, Art. 6(1)(f) GDPR.',
        ]),
        p('Data is never sold or used for advertising or profiling.'),
      ]},
      {heading: 'How long', body: [
        ul([
          'Settings and favorites of a server: while a Muse bot is in the server; they are deleted 30 days after every bot has left.',
          'Dashboard session: until you sign out or it expires (at most 24 hours).',
          'Technical logs: replaced automatically on rotation; the ones in memory are lost on restart.',
          'Authorizations, blocks and the administrative log: as long as they are needed for the security of the service.',
        ]),
      ]},
      {heading: 'Who we share data with', body: [
        p('Muse runs inside Discord, which processes your data under its own privacy policy. Music searches are sent from the Muse server to YouTube, Spotify and SoundCloud without your name or ID. Data is stored on the server that hosts Muse. Discord and the music services may process data outside the European Union under their own policies.'),
      ]},
      {heading: 'Your rights', body: [
        p('You can ask for access, rectification, erasure, restriction and portability of your data and object to the processing. From the dashboard you can delete your own data, and server administrators can export their server\'s data. For any other request write to the data controller:'),
        data.privacy ? `<p>${privacyEmail(data)}</p>` : ownerBlock(data, locale),
        p('You also have the right to lodge a complaint with the Italian data protection authority (Garante per la protezione dei dati personali, www.garanteprivacy.it) or the authority where you live.'),
      ]},
      {heading: 'Cookies', body: [
        p('The site uses only technical cookies, which it needs to work and which therefore need no consent. It uses no analytics, profiling or third-party cookies.'),
        ul([
          'Session (__Host-muse_session): keeps you signed in to the dashboard; lasts for the session, at most 24 hours.',
          'Sign-in state (__Secure-muse_oauth_state): protects the Discord sign-in; 10 minutes.',
          'Sign-in language (__Secure-muse_oauth_lang): remembers the language during the Discord sign-in; 10 minutes.',
        ]),
      ]},
    ],
    terms: (data, locale) => [
      {heading: 'Who provides the service', body: [ownerBlock(data, locale)]},
      {heading: 'The service', body: [
        p('Muse is a set of Discord music bots with a web dashboard. It is an open source fork (MIT license) of museofficial/muse. This instance is open on request: the bots only work in authorized servers.'),
      ]},
      {heading: 'Acceptable use', body: [
        ul([
          'Use Muse in line with Discord\'s Terms of Service and the terms of YouTube, Spotify and SoundCloud.',
          'You are responsible for the content you ask it to play and for respecting copyright.',
          'Do not use Muse to harass other users, get around technical limits or overload the service.',
        ]),
        p('In case of abuse we may block a user or a server and remove the bots.'),
      ]},
      {heading: 'Plans', body: [
        p('The free plan costs nothing. Paid plans are activated on request through the contacts on the pricing page; price, duration and conditions are agreed before activation.'),
      ]},
      {heading: 'Availability and liability', body: [
        p('The service is provided as is, with no guarantee of continuous availability: it may be suspended for maintenance or changes at Discord or the music services, or discontinued. To the extent permitted by law we are not liable for indirect damages arising from the use of, or inability to use, the service.'),
      ]},
      {heading: 'Changes and governing law', body: [
        p('These terms may change; the date at the top of the page shows the latest version. Italian law applies, without prejudice to the mandatory rights of consumers.'),
      ]},
    ],
    legal: (data, locale) => [
      {heading: 'Owner of the site', body: [ownerBlock(data, locale)]},
      {heading: 'Software', body: [
        p('Muse is an open source fork of museofficial/muse, released under the MIT license. The code is public on GitHub.'),
        `<p>${external('https://github.com/haxurus/muse', 'github.com/haxurus/muse')}</p>`,
      ]},
      {heading: 'Trademarks', body: [
        p('Discord, YouTube, Spotify and SoundCloud are trademarks of their respective owners. Muse is not affiliated with or endorsed by them.'),
      ]},
    ],
  },
};

/** Trusted markup of one legal page for the legal.html template. */
export const legalPageMarkup = (doc: LegalDoc, data: LegalData, locale: Locale): Record<string, string> => {
  const strings = STRINGS[locale];
  const sections = SECTIONS[locale][doc](data, locale)
    .map(section => `<section><h2>${escapeHtml(section.heading)}</h2>${section.body.join('')}</section>`)
    .join('\n');
  return {
    legalTitle: escapeHtml(strings.titles[doc]),
    legalDescription: escapeHtml(strings.descriptions[doc]),
    legalKicker: escapeHtml(strings.kicker),
    legalUpdated: escapeHtml(strings.updated.replace('{date}', formatDay(legalUpdatedAt(doc, data), locale))),
    legalBody: sections,
  };
};

/**
 * Footer line of every page: "Muse © 2026 · Made by <brand>", the legal pages, then the VAT number,
 * address and PEC only when the file has them.
 */
export const footerMarkup = (data: LegalData, locale: Locale): string => {
  const strings = STRINGS[locale];
  const brandHref = data.brand.website ?? data.brand.github;
  const brand = brandHref ? external(brandHref, data.brand.name) : escapeHtml(data.brand.name);
  const parts = [
    `Muse © 2026 · ${escapeHtml(strings.madeBy)} ${brand}`,
    ...LEGAL_DOCS.map(doc => `<a href="${localizedPath(locale, `/${doc}`)}">${escapeHtml(strings.titles[doc])}</a>`),
    ...(data.tax.vatNumber ? [`${escapeHtml(strings.vat)} ${escapeHtml(data.tax.vatNumber)}`] : []),
    ...(data.owner?.address ? [escapeHtml(formatAddress(data.owner.address))] : []),
    ...(data.owner?.pec ? [`${escapeHtml(strings.pec)} ${mailto(data.owner.pec)}`] : []),
  ];
  return `<span class="footer-legal">${parts.join(' · ')}</span>`;
};
