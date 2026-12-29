// America/Chicago time shaping matching python zoneinfo
// output: isoformat offsets, %H:%M %Z, central dates.
const TZ = 'America/Chicago';
const fmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23', timeZoneName: 'short' });

export function centralParts(instantMs) {
  const parts = {};
  for (const p of fmt.formatToParts(new Date(instantMs)))
    parts[p.type] = p.value;
  return { year: +parts.year, month: +parts.month, day: +parts.day,
    hour: +parts.hour % 24, minute: +parts.minute,
    second: +parts.second, zone: parts.timeZoneName };
}

export function centralOffsetMin(instantMs) {
  const p = centralParts(instantMs);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day,
    p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(instantMs / 1000) * 1000) / 60000);
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
export function offsetStr(min) {
  const sign = min < 0 ? '-' : '+';
  const abs = Math.abs(min);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// wall-clock fields in a fixed offset -> python isoformat shape
export function isoInOffset(instantMs, offsetMin, micros = null) {
  const d = new Date(instantMs + offsetMin * 60000);
  let out = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`
    + `-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}`
    + `:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  if (micros) out += '.' + String(micros).padStart(6, '0');
  return out + offsetStr(offsetMin);
}

export function centralIso(instantMs, micros = null) {
  return isoInOffset(instantMs, centralOffsetMin(instantMs), micros);
}

export function centralDate(instantMs) {
  const p = centralParts(instantMs);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function centralTime(instantMs) {
  const p = centralParts(instantMs);
  return `${pad(p.hour)}:${pad(p.minute)} ${p.zone}`;
}

// parse an iso-ish timestamp the way python fromisoformat
// does for the shapes tenants accept: date, optional time,
// optional fractional, Z or ±HH:MM[:SS] offset. naive means
// central wall time (tenant convention). returns
// {ms, offsetMin (null when naive), micros} or null.
export function parseIso(str) {
  const m = String(str).trim().match(new RegExp(
    '^(\\d{4})-(\\d{2})-(\\d{2})(?:[T ](\\d{2}):(\\d{2})'
    + '(?::(\\d{2})(?:\\.(\\d{1,6}))?)?)?'
    + '(Z|[+-]\\d{2}:?\\d{2}(?::?\\d{2})?)?$'));
  if (!m) return null;
  const [, y, mo, d, h = '0', mi = '0', s = '0', frac, zone] = m;
  const micros = frac ? Number(frac.padEnd(6, '0')) : 0;
  const wallUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s,
    Math.floor(micros / 1000));
  // reject overflow dates python would reject (2026-02-31)
  const chk = new Date(wallUtc);
  if (chk.getUTCFullYear() !== +y || chk.getUTCMonth() !== +mo - 1
      || chk.getUTCDate() !== +d || chk.getUTCHours() !== +h
      || chk.getUTCMinutes() !== +mi || chk.getUTCSeconds() !== +s)
    return null;
  if (!zone) {
    // naive central wall time: find offset that round-trips
    let offset = centralOffsetMin(wallUtc);
    let ms = wallUtc - offset * 60000;
    const offset2 = centralOffsetMin(ms);
    if (offset2 !== offset) { offset = offset2; ms = wallUtc - offset * 60000; }
    return { ms, offsetMin: null, micros };
  }
  if (zone === 'Z') return { ms: wallUtc, offsetMin: 0, micros };
  const zm = zone.match(/^([+-])(\d{2}):?(\d{2})/);
  const offsetMin = (zm[1] === '-' ? -1 : 1)
    * (Number(zm[2]) * 60 + Number(zm[3]));
  return { ms: wallUtc - offsetMin * 60000, offsetMin, micros };
}

// python dt.isoformat() for a parsed timestamp: keeps the
// input offset, naive gets the central offset it resolved to.
export function isoformatParsed(parsed) {
  const offset = parsed.offsetMin ?? centralOffsetMin(parsed.ms);
  return isoInOffset(parsed.ms, offset, parsed.micros || null);
}

export function nowCentralIso() {
  const now = Date.now();
  return centralIso(now, (now % 1000) * 1000);
}

export function nowUtcIso() {
  // python datetime.now(timezone.utc).isoformat(): +00:00,
  // microseconds when nonzero
  const now = Date.now();
  return isoInOffset(now, 0, (now % 1000) * 1000 || null);
}
