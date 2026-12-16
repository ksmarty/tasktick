/**
 * Minimal vCard reader for CardDAV contacts.
 *
 * Only what a birthday feature needs: display name, UID and BDAY. Handles
 * vCard 3.0/4.0 line folding, quoted parameters and the `--MM-DD` /
 * `X-APPLE-OMIT-YEAR` forms Apple uses when a contact has no birth year.
 */

export interface ParsedBirthday {
  uid: string | null;
  displayName: string;
  birthYear: number | null;
  birthMonth: number;
  birthDay: number;
}

interface RawProperty {
  name: string;
  params: Map<string, string[]>;
  value: string;
}

/** Joins folded continuation lines (RFC 6350 §3.2) into logical lines. */
function unfold(text: string): string[] {
  const raw = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const lines: string[] = [];
  for (const line of raw) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }
  return lines;
}

function splitOutsideQuotes(input: string, separator: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === '"') {
      quoted = !quoted;
      current += ch;
    } else if (ch === separator && !quoted) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function parsePropertyLine(line: string): RawProperty | null {
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') quoted = !quoted;
    else if (ch === ':' && !quoted) {
      colon = i;
      break;
    }
  }
  if (colon < 0) return null;
  const left = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const parts = splitOutsideQuotes(left, ';');
  const name = (parts[0] ?? '').trim().toUpperCase();
  if (!name) return null;
  const params = new Map<string, string[]>();
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toUpperCase();
    if (!key) continue;
    const values = splitOutsideQuotes(part.slice(eq + 1), ',').map((v) =>
      v.trim().replace(/^"|"$/g, ''),
    );
    params.set(key, [...(params.get(key) ?? []), ...values]);
  }
  return { name, params, value };
}

/** Unescapes vCard text escapes and drops Apple's `itemN.` group prefix. */
function propertyName(raw: string): string {
  const dot = raw.indexOf('.');
  return dot > 0 ? raw.slice(dot + 1) : raw;
}

function unescapeText(value: string): string {
  return value.replace(/\\([\\,;nN])/g, (_, esc: string) => {
    if (esc === 'n' || esc === 'N') return ' ';
    return esc;
  });
}

function daysInMonth(month: number, year: number | null): number {
  if (month === 2) {
    const leap = year === null ? true : (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * Parses a BDAY value into month/day plus optional year.
 *
 * Returns null for values the birthday model cannot represent (partial dates
 * like `--04`, date-times are accepted and only their date part kept).
 */
export function parseBday(value: string, omitYearParam: number | null = null): {
  birthYear: number | null;
  birthMonth: number;
  birthDay: number;
} | null {
  const datePart = value.trim().replace(/\s+/g, '').split('T')[0] ?? '';
  let year: number | null = null;
  let month = 0;
  let day = 0;

  let match = /^(\d{4})(\d{2})(\d{2})$/.exec(datePart);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else if ((match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart))) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else if ((match = /^--(\d{2})-?(\d{2})$/.exec(datePart))) {
    month = Number(match[1]);
    day = Number(match[2]);
  } else {
    return null;
  }

  // Apple writes a placeholder year (1604) plus X-APPLE-OMIT-YEAR when the
  // contact's card has "no year"; both mean the same thing as `--MM-DD`.
  if (year !== null && (year === 1604 || (omitYearParam !== null && year === omitYearParam))) {
    year = null;
  }
  if (year !== null && (year < 1000 || year > 2999)) year = null;

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(month, year)) return null;
  return { birthYear: year, birthMonth: month, birthDay: day };
}

function nameFromN(value: string): string | null {
  const parts = splitOutsideQuotes(value, ';').map((part) => unescapeText(part.trim()));
  const family = parts[0] ?? '';
  const given = parts[1] ?? '';
  const joined = [given, family].filter(Boolean).join(' ').trim();
  return joined || null;
}

/** Parses every VCARD in a payload that carries a usable BDAY. */
export function parseBirthdayContacts(text: string): ParsedBirthday[] {
  const out: ParsedBirthday[] = [];
  let inCard = false;
  let props: RawProperty[] = [];

  const flush = () => {
    if (props.length === 0) return;
    const byName = (name: string) => props.find((p) => p.name === name);
    const bdayProp = byName('BDAY');
    if (!bdayProp) return;
    const omitRaw = bdayProp.params.get('X-APPLE-OMIT-YEAR')?.[0];
    const omitYear = omitRaw && /^\d{4}$/.test(omitRaw) ? Number(omitRaw) : null;
    const parsed = parseBday(bdayProp.value, omitYear);
    if (!parsed) return;

    const fn = byName('FN');
    const n = byName('N');
    const uid = byName('UID');
    const displayName =
      (fn ? unescapeText(fn.value).trim() : '') || (n ? nameFromN(n.value) : '') || '';
    if (!displayName) return;

    out.push({
      uid: uid ? uid.value.trim() || null : null,
      displayName,
      ...parsed,
    });
  };

  for (const line of unfold(text)) {
    const parsed = parsePropertyLine(line);
    if (!parsed) continue;
    const name = propertyName(parsed.name);
    if (name === 'BEGIN' && parsed.value.trim().toUpperCase() === 'VCARD') {
      inCard = true;
      props = [];
    } else if (name === 'END' && parsed.value.trim().toUpperCase() === 'VCARD') {
      if (inCard) flush();
      inCard = false;
      props = [];
    } else if (inCard) {
      props.push({ ...parsed, name });
    }
  }
  return out;
}
