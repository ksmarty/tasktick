/**
 * CardDAV side of iCloud contacts: discover addressbooks, pull every vCard.
 *
 * iCloud serves CardDAV from `contacts.icloud.com` even when the account was
 * connected as `caldav.icloud.com` (or a `pXX-caldav.icloud.com` shard), so the
 * same username + app-specific password the calendar sync already stores works
 * for contacts — no second login.
 */
import { CalDavError } from '@/server/caldav/errors';
import { hrefOfProp, propfindBody, propNode, propText } from '@/server/caldav/discovery';
import { createTransport, normalizeServerUrl, type Transport } from '@/server/caldav/http';
import type { CalDavClientOptions, CalDavCredentials } from '@/server/caldav/types';
import { NS, buildXml, childNamed, el, textOf, type XmlElement } from '@/server/caldav/xml';

export interface CardDavContactResource {
  addressbookHref: string;
  /** Absolute object URL. */
  href: string;
  etag: string | null;
  vcard: string;
}

export interface CardDavAddressbook {
  href: string;
  displayName: string;
}

export interface CardDavContactSet {
  addressbooks: CardDavAddressbook[];
  contacts: CardDavContactResource[];
}

const WELL_KNOWN_PATH = '/.well-known/carddav';
const PROPFIND_HEADERS: Record<string, string> = {
  'Content-Type': 'application/xml; charset=utf-8',
  Depth: '0',
};

const PRINCIPAL_BODY = propfindBody([el('current-user-principal', NS.DAV)]);
const HOME_BODY = propfindBody([el('addressbook-home-set', NS.CARDDAV)]);
const ADDRESSBOOKS_BODY = propfindBody([
  el('resourcetype', NS.DAV),
  el('displayname', NS.DAV),
]);

/** REPORT addressbook-query — every object with its etag and vCard payload. */
const ADDRESSBOOK_QUERY_BODY = buildXml(
  el('addressbook-query', NS.CARDDAV, {
    children: [
      el('prop', NS.DAV, {
        children: [el('getetag', NS.DAV), el('address-data', NS.CARDDAV)],
      }),
      el('filter', NS.CARDDAV),
    ],
  }),
);

/**
 * Maps a calendar URL to the matching CardDAV base. iCloud accounts connected
 * through `caldav.icloud.com` talk CardDAV on `contacts.icloud.com`.
 */
export function contactsServerUrl(serverUrl: string): string {
  let url: URL;
  try {
    url = new URL(normalizeServerUrl(serverUrl));
  } catch {
    return serverUrl;
  }
  const host = url.hostname.toLowerCase();
  if (
    host === 'caldav.icloud.com' ||
    host === 'contacts.icloud.com' ||
    /^p\d+-caldav\.icloud\.com$/.test(host)
  ) {
    return 'https://contacts.icloud.com';
  }
  return normalizeServerUrl(serverUrl);
}

/** Base URLs to try, in order: the contacts host, then a carddav.* sibling. */
export function cardDavCandidates(serverUrl: string): string[] {
  const primary = contactsServerUrl(serverUrl);
  const out = [primary];
  try {
    const url = new URL(primary);
    const host = url.hostname.toLowerCase();
    if (host.startsWith('caldav.')) {
      url.hostname = `carddav.${host.slice('caldav.'.length)}`;
      if (!out.includes(url.origin)) out.push(url.origin);
    }
  } catch {
    /* keep the primary only */
  }
  return out;
}

/** One PROPFIND for current-user-principal; null unless a 207 named one. */
async function locatePrincipal(transport: Transport, url: string): Promise<string | null> {
  const result = await transport.multistatus({
    method: 'PROPFIND',
    url,
    headers: PROPFIND_HEADERS,
    body: PRINCIPAL_BODY,
  });
  if (!result.multistatus) {
    // Bad credentials fail the same way on every host, so stop instead of
    // falling through to the root probe and the sibling candidate.
    if (result.status === 401 || result.status === 403) transport.throwForStatus(result, 'PROPFIND');
    return null;
  }
  for (const response of result.multistatus.responses) {
    const href = hrefOfProp(response.props, 'current-user-principal', NS.DAV);
    if (href) return transport.resolve(href, result.finalUrl);
  }
  return null;
}

async function discoverAddressbooks(
  transport: Transport,
): Promise<CardDavAddressbook[]> {
  const wellKnown = transport.resolve(WELL_KNOWN_PATH);
  const principalUrl =
    (await locatePrincipal(transport, wellKnown)) ??
    (await locatePrincipal(transport, transport.resolve('/')));
  if (!principalUrl) {
    throw new CalDavError(
      `No CardDAV principal found — PROPFIND ${wellKnown} and ${transport.baseUrl}/ both lacked current-user-principal`,
      { status: 0, method: 'PROPFIND', url: wellKnown, retryable: false },
    );
  }

  const home = await transport.expectMultistatus({
    method: 'PROPFIND',
    url: principalUrl,
    headers: PROPFIND_HEADERS,
    body: HOME_BODY,
  });
  const homeProp = home.multistatus!.responses[0];
  const homeHref = homeProp
    ? hrefOfProp(homeProp.props, 'addressbook-home-set', NS.CARDDAV)
    : null;
  const homeUrl = homeHref ? transport.resolve(homeHref, home.finalUrl) : principalUrl;

  const listing = await transport.expectMultistatus({
    method: 'PROPFIND',
    url: homeUrl,
    headers: { 'Content-Type': 'application/xml; charset=utf-8', Depth: '1' },
    body: ADDRESSBOOKS_BODY,
  });

  const addressbooks: CardDavAddressbook[] = [];
  for (const response of listing.multistatus!.responses) {
    const resourceType = propNode(response.props, 'resourcetype', NS.DAV);
    const isAddressbook = resourceType
      ? childNamed(resourceType, 'addressbook', NS.CARDDAV) !== null ||
        resourceType.children.some((child) => child.localName === 'addressbook')
      : false;
    if (!isAddressbook) continue;
    const href = transport.resolve(response.href, listing.finalUrl);
    const displayName =
      propText(response.props, 'displayname', NS.DAV) ?? lastSegment(href) ?? 'Contacts';
    addressbooks.push({ href, displayName });
  }
  return addressbooks;
}

interface ReportEntry {
  href: string;
  etag: string | null;
  vcard: string | null;
}

function extractEntries(
  responses: { href: string; props: Parameters<typeof propText>[0] }[],
  transport: Transport,
  baseUrl: string,
): ReportEntry[] {
  const entries: ReportEntry[] = [];
  for (const response of responses) {
    const vcard = propNode(response.props, 'address-data', NS.CARDDAV)
      ? textOf(propNode(response.props, 'address-data', NS.CARDDAV))
      : null;
    entries.push({
      href: transport.resolve(response.href, baseUrl),
      etag: propText(response.props, 'getetag', NS.DAV),
      vcard: vcard || null,
    });
  }
  return entries;
}

/**
 * Pulls every contact from every addressbook. REPORT is tried first; servers
 * that reject the query fall back to a Depth:1 PROPFIND with address-data.
 */
async function fetchAddressbook(
  transport: Transport,
  addressbookHref: string,
): Promise<CardDavContactResource[]> {
  let entries: ReportEntry[] = [];

  const report = await transport.multistatus({
    method: 'REPORT',
    url: addressbookHref,
    headers: { 'Content-Type': 'application/xml; charset=utf-8', Depth: '1' },
    body: ADDRESSBOOK_QUERY_BODY,
  });
  if (report.multistatus) {
    entries = extractEntries(report.multistatus.responses, transport, report.finalUrl);
  } else {
    const body = propfindBody([
      el('getetag', NS.DAV),
      el('address-data', NS.CARDDAV),
    ]);
    const listing = await transport.expectMultistatus({
      method: 'PROPFIND',
      url: addressbookHref,
      headers: { 'Content-Type': 'application/xml; charset=utf-8', Depth: '1' },
      body,
    });
    entries = extractEntries(listing.multistatus!.responses, transport, listing.finalUrl);
  }

  const contacts: CardDavContactResource[] = [];
  for (const entry of entries) {
    if (!entry.vcard) continue;
    if (!/BEGIN:VCARD/i.test(entry.vcard)) continue;
    contacts.push({
      addressbookHref,
      href: entry.href,
      etag: entry.etag,
      vcard: entry.vcard,
    });
  }
  return contacts;
}

async function fetchFromBase(
  credentials: CalDavCredentials,
  baseUrl: string,
  options: CalDavClientOptions,
): Promise<CardDavContactSet> {
  const transport = createTransport({ ...credentials, serverUrl: baseUrl }, options);
  const addressbooks = await discoverAddressbooks(transport);
  const contacts: CardDavContactResource[] = [];
  for (const addressbook of addressbooks) {
    contacts.push(...(await fetchAddressbook(transport, addressbook.href)));
  }
  return { addressbooks, contacts };
}

/**
 * Fetches every CardDAV contact for an account. Tries the contacts host first
 * and any carddav.* sibling after; a discovery miss on one is not fatal while
 * another candidate answers.
 */
export async function fetchCardDavContacts(
  credentials: CalDavCredentials,
  options: CalDavClientOptions = {},
): Promise<CardDavContactSet> {
  const candidates = cardDavCandidates(credentials.serverUrl);
  let lastError: unknown = null;
  for (const baseUrl of candidates) {
    try {
      return await fetchFromBase(credentials, baseUrl, options);
    } catch (error) {
      lastError = error;
      // Credentials are wrong everywhere — try nothing else.
      if (error instanceof CalDavError && (error.status === 401 || error.status === 403)) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new CalDavError('CardDAV discovery failed for every candidate host', {
        status: 0,
        method: 'PROPFIND',
        url: candidates[0] ?? credentials.serverUrl,
        retryable: false,
      });
}

function lastSegment(href: string): string | null {
  try {
    const path = new URL(href).pathname.replace(/\/+$/, '');
    const segment = path.slice(path.lastIndexOf('/') + 1);
    return segment ? decodeURIComponent(segment) : null;
  } catch {
    return null;
  }
}
