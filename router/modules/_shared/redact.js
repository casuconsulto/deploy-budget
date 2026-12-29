// public-output redaction, ported from the identical
// redact.py in cads-api / discourse-api / blog api: oz's own
// material is public, other people's names become roles on
// the way out. db stores verbatim; this is the one place
// public reads pass through. keep in step with redact.py —
// a new name gets a line here and there before it is posted.
const REDACTIONS = [
  [/\bSabrina\b/gi, 'my child'],
  [/\bSab\b/gi, 'my child'],
  [/\bTaylor\b/gi, 'my case manager'],
  [/\bTrevi\b/gi, 'a fellow musician'],
  [/\bRitchie\b/gi, 'another musician'],
  [/\bDJ\b/gi, 'my roommate'],
];

export function redactText(text) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const [pattern, replacement] of REDACTIONS)
    out = out.replace(pattern, replacement);
  return out;
}

export function redactObj(obj) {
  if (Array.isArray(obj)) return obj.map(redactObj);
  if (obj && typeof obj === 'object')
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, redactObj(v)]));
  return redactText(obj);
}
