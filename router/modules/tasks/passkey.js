// webauthn passkey verification + credential registry,
// ported from tasks-api passkey.py (vendored from casu-mcp).
// deliberately narrow: ES256/EdDSA/RS256 only, attestation
// none + packed self only, challenge single-use 180s bound
// to rp+purpose+surface, origin byte-exact, crossOrigin
// false, UP+UV required, signCount clone check. corrupt
// registry fails closed (RegistryError -> 503 in index.js);
// registry writes atomic replace mode 600, format identical
// to the python registry (partitioned by rp_id) so the
// python tenant stays a working rollback.
// state path comes from ctx.vars PASSKEY_STATE per call.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pyJson, sha256hex, timingEq } from '../_shared/http.js';

export class WebAuthnError extends Error {}
export class RegistryError extends Error {}

const CHALLENGE_TTL = 180;
const MAX_CREDENTIALS_PER_RP = 16;
const ALGORITHMS = [-7, -8, -257];
const TRANSPORTS = ['internal', 'hybrid'];

function transportsUnion(existing) {
  const out = [...TRANSPORTS];
  if (Array.isArray(existing))
    for (const t of existing)
      if (typeof t === 'string' && t && !out.includes(t)) out.push(t);
  return out;
}

const challenges = new Map();
const optionsHits = new Map();

export function optionsRateLimited(ip, perMin = 60) {
  const now = Date.now() / 1000;
  const hits = (optionsHits.get(ip) || []).filter((t) => now - t < 60);
  if (hits.length >= perMin) {
    optionsHits.set(ip, hits);
    return true;
  }
  hits.push(now);
  optionsHits.set(ip, hits);
  if (optionsHits.size > 4096)
    for (const [k, v] of optionsHits)
      if (!v.length || now - v.at(-1) >= 60) optionsHits.delete(k);
  return false;
}

export const b64urlEncode = (raw) =>
  Buffer.from(raw).toString('base64url');
export function b64urlDecode(value, what = 'value') {
  if (typeof value !== 'string' || !value
      || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > 65536)
    throw new WebAuthnError(`${what} is not base64url`);
  return Buffer.from(value, 'base64url');
}

// minimal cbor: ints, bytes, text, lists, maps (Map, int or
// text keys), tags unwrapped, simple values, floats,
// indefinite lengths. depth/size capped.
function halfFloat(raw) {
  const bits = raw.readUInt16BE(0);
  const sign = bits & 0x8000 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x3ff;
  if (exp === 0) return sign * (frac / 1024) * 2 ** -14;
  if (exp === 31) return frac ? NaN : sign * Infinity;
  return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}

function cborDecodeAt(data, offset, depth) {
  if (depth > 16 || offset >= data.length)
    throw new WebAuthnError('malformed cbor');
  const initial = data[offset];
  offset += 1;
  const major = initial >> 5, info = initial & 0x1f;
  let arg;
  if (info < 24) arg = info;
  else if (info === 24) {
    if (offset >= data.length) throw new WebAuthnError('malformed cbor');
    arg = data[offset];
    offset += 1;
    if (major === 7) return [cborSimple(arg), offset];
  } else if ([25, 26, 27].includes(info)) {
    const width = { 25: 2, 26: 4, 27: 8 }[info];
    if (offset + width > data.length)
      throw new WebAuthnError('malformed cbor');
    const raw = data.subarray(offset, offset + width);
    offset += width;
    if (major === 7) {
      const v = info === 25 ? halfFloat(raw)
        : info === 26 ? raw.readFloatBE(0) : raw.readDoubleBE(0);
      return [v, offset];
    }
    arg = Number(raw.readBigUInt64BE ? bigUint(raw) : 0);
  } else if (info === 31) arg = null;
  else throw new WebAuthnError('malformed cbor');

  if (major === 0) {
    if (arg === null) throw new WebAuthnError('malformed cbor');
    return [arg, offset];
  }
  if (major === 1) {
    if (arg === null) throw new WebAuthnError('malformed cbor');
    return [-1 - arg, offset];
  }
  if (major === 2 || major === 3) {
    if (arg === null) {
      const chunks = [];
      for (;;) {
        if (offset >= data.length)
          throw new WebAuthnError('malformed cbor');
        if (data[offset] === 0xff) { offset += 1; break; }
        const [chunk, next] = cborDecodeAt(data, offset, depth + 1);
        offset = next;
        if (major === 2 ? !Buffer.isBuffer(chunk)
                        : typeof chunk !== 'string')
          throw new WebAuthnError('malformed cbor');
        chunks.push(chunk);
      }
      return [major === 2 ? Buffer.concat(chunks) : chunks.join(''),
        offset];
    }
    if (offset + arg > data.length)
      throw new WebAuthnError('malformed cbor');
    const raw = data.subarray(offset, offset + arg);
    offset += arg;
    if (major === 2) return [Buffer.from(raw), offset];
    return [raw.toString('utf8'), offset];
  }
  if (major === 4) {
    const items = [];
    if (arg === null) {
      for (;;) {
        if (offset >= data.length)
          throw new WebAuthnError('malformed cbor');
        if (data[offset] === 0xff) { offset += 1; break; }
        const [item, next] = cborDecodeAt(data, offset, depth + 1);
        offset = next;
        items.push(item);
        if (items.length > 256)
          throw new WebAuthnError('cbor too large');
      }
      return [items, offset];
    }
    if (arg > 256) throw new WebAuthnError('cbor too large');
    for (let n = 0; n < arg; n++) {
      const [item, next] = cborDecodeAt(data, offset, depth + 1);
      offset = next;
      items.push(item);
    }
    return [items, offset];
  }
  if (major === 5) {
    const mapping = new Map();
    let seen = 0;
    while (arg === null || seen < arg) {
      if (arg === null) {
        if (offset >= data.length)
          throw new WebAuthnError('malformed cbor');
        if (data[offset] === 0xff) { offset += 1; break; }
      }
      const [key, afterKey] = cborDecodeAt(data, offset, depth + 1);
      offset = afterKey;
      if (typeof key !== 'number' && typeof key !== 'string')
        throw new WebAuthnError('unsupported cbor map key');
      const [value, afterValue] = cborDecodeAt(data, offset, depth + 1);
      offset = afterValue;
      mapping.set(key, value);
      seen += 1;
      if (seen > 256) throw new WebAuthnError('cbor too large');
    }
    return [mapping, offset];
  }
  if (major === 6) return cborDecodeAt(data, offset, depth + 1);
  return [cborSimple(arg), offset];
}

function bigUint(raw) {
  let v = 0n;
  for (const b of raw) v = (v << 8n) | BigInt(b);
  return v;
}

function cborSimple(arg) {
  if (arg === 20) return false;
  if (arg === 21) return true;
  if (arg === 22 || arg === 23) return null;
  throw new WebAuthnError('unsupported cbor simple value');
}

export function cborDecode(data) {
  const [value, offset] = cborDecodeAt(data, 0, 0);
  if (offset !== data.length)
    throw new WebAuthnError('trailing bytes after cbor');
  return value;
}

function publicKeyFromCose(cose) {
  if (!(cose instanceof Map))
    throw new WebAuthnError('credential public key is not a cose map');
  const kty = cose.get(1), alg = cose.get(3);
  if (!ALGORITHMS.includes(alg))
    throw new WebAuthnError('unsupported credential algorithm');
  let jwk;
  if (kty === 2 && alg === -7) {
    if (cose.get(-1) !== 1)
      throw new WebAuthnError('es256 key is not p-256');
    const x = cose.get(-2), y = cose.get(-3);
    if (!Buffer.isBuffer(x) || x.length !== 32
        || !Buffer.isBuffer(y) || y.length !== 32)
      throw new WebAuthnError('es256 key coordinates malformed');
    jwk = { kty: 'EC', crv: 'P-256',
      x: b64urlEncode(x), y: b64urlEncode(y) };
  } else if (kty === 1 && alg === -8) {
    if (cose.get(-1) !== 6)
      throw new WebAuthnError('eddsa key is not ed25519');
    const x = cose.get(-2);
    if (!Buffer.isBuffer(x) || x.length !== 32)
      throw new WebAuthnError('ed25519 key malformed');
    jwk = { kty: 'OKP', crv: 'Ed25519', x: b64urlEncode(x) };
  } else if (kty === 3 && alg === -257) {
    const n = cose.get(-1), e = cose.get(-2);
    if (!Buffer.isBuffer(n) || n.length < 256 || n.length > 512
        || !Buffer.isBuffer(e) || e.length < 1 || e.length > 8)
      throw new WebAuthnError('rsa key malformed');
    const exponent = Number(bigUint(e));
    if (exponent < 3 || exponent % 2 === 0)
      throw new WebAuthnError('rsa exponent malformed');
    jwk = { kty: 'RSA', n: b64urlEncode(n), e: b64urlEncode(e) };
  } else {
    throw new WebAuthnError('credential key type/algorithm mismatch');
  }
  try {
    return [crypto.createPublicKey({ key: jwk, format: 'jwk' }), alg];
  } catch {
    throw new WebAuthnError(alg === -7
      ? 'es256 key point not on curve' : 'credential key malformed');
  }
}

function verifySignature(key, alg, signature, signed) {
  let ok = false;
  try {
    if (alg === -7)
      ok = crypto.verify('sha256', signed,
        { key, dsaEncoding: 'der' }, signature);
    else if (alg === -8)
      ok = crypto.verify(null, signed, key, signature);
    else if (alg === -257)
      ok = crypto.verify('sha256', signed,
        { key, padding: crypto.constants.RSA_PKCS1_PADDING },
        signature);
  } catch { ok = false; }
  if (!ok) throw new WebAuthnError('signature verification failed');
}

function loadRegistry(vars) {
  const p = vars.PASSKEY_STATE || 'data/passkeys.json';
  if (!fs.existsSync(p)) return { version: 1, credentials: {} };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    throw new RegistryError(`passkey registry unreadable: ${e.message}`);
  }
  if (!data || typeof data !== 'object' || data.version !== 1
      || !data.credentials || typeof data.credentials !== 'object'
      || Array.isArray(data.credentials))
    throw new RegistryError('passkey registry malformed');
  for (const [rpId, records] of Object.entries(data.credentials))
    if (!Array.isArray(records) || records.some((r) =>
        !r || typeof r !== 'object'
        || typeof r.credential_id !== 'string'
        || typeof r.public_key_cose !== 'string'))
      throw new RegistryError('passkey registry malformed');
  return data;
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.keys(v).sort()
      .map((k) => [k, sortKeys(v[k])]));
  return v;
}

function saveRegistry(vars, data) {
  const p = vars.PASSKEY_STATE || 'data/passkeys.json';
  const parent = path.dirname(path.resolve(p));
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const tmp = path.join(parent,
    '.passkeys.json.tmp-' + crypto.randomBytes(6).toString('hex'));
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeSync(fd, pyJson(sortKeys(data)) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, p);
    fs.chmodSync(p, 0o600);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

export function credentialsFor(vars, rpId) {
  return [...(loadRegistry(vars).credentials[rpId] || [])];
}
export function enrolledCount(vars, rpId) {
  return credentialsFor(vars, rpId).length;
}

function issueChallenge(rpId, purpose, surface, context) {
  const challenge = b64urlEncode(crypto.randomBytes(32));
  const now = Date.now() / 1000;
  for (const [k, v] of challenges)
    if (v.expires <= now) challenges.delete(k);
  if (challenges.size >= 1024)
    throw new WebAuthnError('too many pending passkey ceremonies');
  challenges.set(challenge, { rpId, purpose, surface,
    context: context || {}, expires: now + CHALLENGE_TTL });
  return challenge;
}

function consumeChallenge(challenge, rpId, purpose, surface) {
  const entry = challenges.get(challenge);
  challenges.delete(challenge);
  if (!entry)
    throw new WebAuthnError('unknown or already-used challenge');
  if (entry.expires <= Date.now() / 1000)
    throw new WebAuthnError('challenge expired — start again');
  if (entry.rpId !== rpId || entry.purpose !== purpose
      || entry.surface !== surface)
    throw new WebAuthnError('challenge was issued for another ceremony');
  return entry.context;
}

export function creationOptions(vars, rpId, rpName, surface) {
  const existing = credentialsFor(vars, rpId);
  const challenge = issueChallenge(rpId, 'enroll', surface, null);
  return {
    challenge,
    rp: { id: rpId, name: rpName },
    user: {
      id: b64urlEncode(crypto.createHash('sha256')
        .update('oz:' + rpId).digest().subarray(0, 16)),
      name: 'oz',
      displayName: 'oz',
    },
    pubKeyCredParams: ALGORITHMS.map((alg) =>
      ({ type: 'public-key', alg })),
    timeout: CHALLENGE_TTL * 1000,
    attestation: 'none',
    excludeCredentials: existing.map((r) => ({
      type: 'public-key', id: r.credential_id,
      transports: transportsUnion(r.transports) })),
    authenticatorSelection: {
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    },
  };
}

export function requestOptions(vars, rpId, surface) {
  const existing = credentialsFor(vars, rpId);
  const challenge = issueChallenge(rpId, 'login', surface, null);
  return {
    challenge,
    rpId,
    timeout: CHALLENGE_TTL * 1000,
    userVerification: 'required',
    allowCredentials: existing.map((r) => ({
      type: 'public-key', id: r.credential_id,
      transports: transportsUnion(r.transports) })),
  };
}

function parseClientData(raw, expectedType, origin) {
  let data;
  try { data = JSON.parse(raw.toString('utf8')); }
  catch { throw new WebAuthnError('clientDataJSON is not json'); }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new WebAuthnError('clientDataJSON is not an object');
  if (data.type !== expectedType)
    throw new WebAuthnError('clientData type mismatch');
  if (data.origin !== origin)
    throw new WebAuthnError('clientData origin mismatch');
  if (data.crossOrigin !== false)
    throw new WebAuthnError('cross-origin ceremony refused');
  if (typeof data.challenge !== 'string' || !data.challenge)
    throw new WebAuthnError('clientData challenge missing');
  return data.challenge;
}

function parseAuthData(raw, rpId, requireAttested) {
  if (raw.length < 37)
    throw new WebAuthnError('authenticatorData too short');
  const rpHash = raw.subarray(0, 32), flags = raw[32];
  if (!timingEq(rpHash.toString('hex'),
      crypto.createHash('sha256').update(rpId).digest('hex')))
    throw new WebAuthnError('rpIdHash mismatch');
  if (!(flags & 0x01))
    throw new WebAuthnError('user presence not asserted');
  if (!(flags & 0x04))
    throw new WebAuthnError('user verification required');
  const signCount = raw.readUInt32BE(33);
  let offset = 37;
  let credentialId = null, coseRaw = null;
  if (flags & 0x40) {
    if (raw.length < offset + 18)
      throw new WebAuthnError('attested credential data truncated');
    offset += 16;
    const credLen = raw.readUInt16BE(offset);
    offset += 2;
    if (credLen === 0 || offset + credLen > raw.length)
      throw new WebAuthnError('credential id truncated');
    credentialId = raw.subarray(offset, offset + credLen);
    offset += credLen;
    const [cose, consumed] = cborDecodeAt(raw, offset, 0);
    coseRaw = raw.subarray(offset, consumed);
    offset = consumed;
    publicKeyFromCose(cose);
  } else if (requireAttested) {
    throw new WebAuthnError('attested credential data missing');
  }
  if (offset !== raw.length && !(flags & 0x80))
    throw new WebAuthnError('trailing bytes in authenticatorData');
  return { flags, signCount, credentialId, coseRaw };
}

function credentialParts(credential) {
  if (!credential || typeof credential !== 'object'
      || credential.type !== 'public-key')
    throw new WebAuthnError('credential must be a public-key credential');
  const credId = credential.id;
  const rawId = credential.rawId ?? credId;
  if (typeof credId !== 'string' || rawId !== credId)
    throw new WebAuthnError('credential id mismatch');
  b64urlDecode(credId, 'credential id');
  const response = credential.response;
  if (!response || typeof response !== 'object')
    throw new WebAuthnError('credential response missing');
  return [credId, response];
}

export function finishEnrollment(vars, rpId, origin, surface,
                                 credential) {
  const [credId, response] = credentialParts(credential);
  const clientData = b64urlDecode(response.clientDataJSON,
    'clientDataJSON');
  const challenge = parseClientData(clientData, 'webauthn.create',
    origin);
  consumeChallenge(challenge, rpId, 'enroll', surface);
  const attestation = cborDecode(b64urlDecode(
    response.attestationObject, 'attestationObject'));
  if (!(attestation instanceof Map))
    throw new WebAuthnError('attestationObject is not a map');
  const fmt = attestation.get('fmt');
  const attStmt = attestation.get('attStmt');
  const authData = attestation.get('authData');
  if (!(attStmt instanceof Map) || !Buffer.isBuffer(authData))
    throw new WebAuthnError('attestationObject malformed');
  const parsed = parseAuthData(authData, rpId, true);
  if (b64urlEncode(parsed.credentialId) !== credId)
    throw new WebAuthnError('credential id does not match attestation');
  const cose = cborDecode(parsed.coseRaw);
  const [key, alg] = publicKeyFromCose(cose);
  if (fmt === 'none') {
    if (attStmt.size)
      throw new WebAuthnError('none attestation with a statement');
  } else if (fmt === 'packed') {
    if (attStmt.has('x5c'))
      throw new WebAuthnError(
        'packed attestation with certificate chain refused '
        + '(self attestation only)');
    if (attStmt.get('alg') !== alg)
      throw new WebAuthnError('packed attestation algorithm mismatch');
    const signature = attStmt.get('sig');
    if (!Buffer.isBuffer(signature))
      throw new WebAuthnError('packed attestation signature missing');
    verifySignature(key, alg, signature, Buffer.concat([
      authData,
      crypto.createHash('sha256').update(clientData).digest() ]));
  } else {
    throw new WebAuthnError(
      `unsupported attestation format '${fmt}'`);
  }
  let transports = response.transports;
  if (!Array.isArray(transports) || transports.length > 8
      || transports.some((t) => typeof t !== 'string' || t.length > 32))
    transports = [];
  transports = transportsUnion(transports);
  const record = {
    credential_id: credId,
    public_key_cose: b64urlEncode(parsed.coseRaw),
    alg,
    sign_count: parsed.signCount,
    transports,
    created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
  const registry = loadRegistry(vars);
  const records = registry.credentials[rpId] ||= [];
  if (records.some((r) => r.credential_id === credId))
    throw new WebAuthnError('this passkey is already enrolled');
  if (records.length >= MAX_CREDENTIALS_PER_RP)
    throw new WebAuthnError('too many enrolled passkeys for this rp');
  records.push(record);
  saveRegistry(vars, registry);
  return record;
}

export function finishLogin(vars, rpId, origin, surface, credential) {
  const [credId, response] = credentialParts(credential);
  const clientData = b64urlDecode(response.clientDataJSON,
    'clientDataJSON');
  const challenge = parseClientData(clientData, 'webauthn.get', origin);
  const context = consumeChallenge(challenge, rpId, 'login', surface);
  const authData = b64urlDecode(response.authenticatorData,
    'authenticatorData');
  const signature = b64urlDecode(response.signature, 'signature');
  const parsed = parseAuthData(authData, rpId, false);
  const registry = loadRegistry(vars);
  const records = registry.credentials[rpId] || [];
  const record = records.find((r) => r.credential_id === credId);
  if (!record)
    throw new WebAuthnError('passkey not enrolled for this surface');
  const cose = cborDecode(b64urlDecode(record.public_key_cose,
    'stored public key'));
  const [key, alg] = publicKeyFromCose(cose);
  verifySignature(key, alg, signature, Buffer.concat([
    authData,
    crypto.createHash('sha256').update(clientData).digest() ]));
  const storedCount = record.sign_count || 0;
  const presented = parsed.signCount;
  if (storedCount && presented <= storedCount)
    throw new WebAuthnError(
      'signCount did not advance — possible cloned '
      + 'authenticator, refused');
  if (presented > storedCount) {
    record.sign_count = presented;
    saveRegistry(vars, registry);
  }
  return [{ ...record }, context];
}

// browser helper, verbatim from passkey.py PASSKEY_JS
export const PASSKEY_JS = `
function pkB64ToBuf(s){s=s.replace(/-/g,"+").replace(/_/g,"/");
  while(s.length%4)s+="=";const b=atob(s),u=new Uint8Array(b.length);
  for(let i=0;i<b.length;i++)u[i]=b.charCodeAt(i);return u.buffer;}
function pkBufToB64(buf){const u=new Uint8Array(buf);let s="";
  for(let i=0;i<u.length;i++)s+=String.fromCharCode(u[i]);
  return btoa(s).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");}
function pkSerialize(cred){const r=cred.response,out={
  id:cred.id,rawId:pkBufToB64(cred.rawId),type:cred.type,response:{
  clientDataJSON:pkBufToB64(r.clientDataJSON)}};
  if(r.attestationObject)out.response.attestationObject=
    pkBufToB64(r.attestationObject);
  if(r.getTransports)try{out.response.transports=r.getTransports();}
    catch(e){}
  if(r.authenticatorData)out.response.authenticatorData=
    pkBufToB64(r.authenticatorData);
  if(r.signature)out.response.signature=pkBufToB64(r.signature);
  if(r.userHandle)out.response.userHandle=pkBufToB64(r.userHandle);
  return out;}
function pkTransports(t){const out=["internal","hybrid"];
  (t||[]).forEach(x=>{if(out.indexOf(x)<0)out.push(x);});return out;}
async function pkCreate(options){options.challenge=
  pkB64ToBuf(options.challenge);options.user.id=
  pkB64ToBuf(options.user.id);
  options.authenticatorSelection=Object.assign(
    {},options.authenticatorSelection,
    {residentKey:"required",requireResidentKey:true,
     userVerification:"required"});
  (options.excludeCredentials||[]).forEach(c=>{c.id=pkB64ToBuf(c.id);
    c.transports=pkTransports(c.transports);});
  return pkSerialize(await navigator.credentials.create(
    {publicKey:options}));}
async function pkGet(options){options.challenge=
  pkB64ToBuf(options.challenge);
  (options.allowCredentials||[]).forEach(c=>{c.id=pkB64ToBuf(c.id);
    c.transports=pkTransports(c.transports);});
  return pkSerialize(await navigator.credentials.get(
    {publicKey:options}));}
async function pkPost(url,body){const r=await fetch(url,{method:"POST",
  headers:{"content-type":"application/json"},
  body:JSON.stringify(body||{})});let data=null;
  try{data=await r.json();}catch(e){}
  return {status:r.status,data:data};}
function pkSupported(){return !!window.PublicKeyCredential;}
`;
