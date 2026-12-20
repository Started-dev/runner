import fs from 'node:fs/promises';
import path from 'node:path';
import {constants} from 'node:fs';
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
// Signed usage receipts: HMAC-SHA256 over a canonical JSON serialization, domain-separated by format and version.
// HMAC proves a receipt was produced by a holder of the key and was not altered; it does not prove the host is honest.
export const RECEIPT_FORMAT='started.runner.usage-receipt';
export const RECEIPT_VERSION=1;
const DOMAIN=RECEIPT_FORMAT+'/v'+RECEIPT_VERSION+'\n';
const MAX_BYTES=32768,MAX_DEPTH=12;
// Canonical form: object keys sorted by UTF-16 code units, no whitespace, finite numbers in ECMAScript shortest
// form, strings as JSON. undefined, functions, non-plain objects, NaN/Infinity and cycles are rejected.
export function canonicalJson(value){
 const out=[];let size=0;
 const emit=s=>{size+=s.length;if(size>MAX_BYTES)throw Error('Receipt too large.');out.push(s);};
 const walk=(v,depth)=>{
  if(depth>MAX_DEPTH)throw Error('Receipt nesting too deep.');
  if(v===null||typeof v==='boolean')return emit(String(v));
  if(typeof v==='number'){if(!Number.isFinite(v))throw Error('Receipt numbers must be finite.');return emit(JSON.stringify(v));}
  if(typeof v==='string')return emit(JSON.stringify(v));
  if(Array.isArray(v)){emit('[');v.forEach((x,i)=>{if(i)emit(',');walk(x,depth+1);});return emit(']');}
  if(typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype){
   emit('{');Object.keys(v).sort().forEach((k,i)=>{if(v[k]===undefined)throw Error('Receipt values must be defined.');if(i)emit(',');emit(JSON.stringify(k));emit(':');walk(v[k],depth+1);});return emit('}');
  }
  throw Error('Unsupported receipt value.');
 };
 walk(value,0);return out.join('');
}
// Key material: one line of hex (>=64 chars) or base64url (>=43 chars), i.e. at least 32 random bytes.
export function decodeReceiptKey(text){
 const s=typeof text==='string'?text.trim():'';let key;
 if(/^(?:[0-9a-f]{2}){32,256}$/i.test(s))key=Buffer.from(s,'hex');
 else if(/^[A-Za-z0-9_-]{43,683}$/.test(s))key=Buffer.from(s,'base64url');
 if(!key||key.length<32)throw Error('Receipt key must be at least 32 bytes encoded as hex or base64url.');
 return key;
}
export const receiptKeyId=key=>createHash('sha256').update('started.runner.receipt-key-id\n').update(key).digest('hex').slice(0,16);
// Reads a private key file (regular, not a link, not group/world accessible). The key is never logged or returned in errors.
export async function loadReceiptKey(file){
 if(typeof file!=='string'||!path.isAbsolute(file))throw Error('Receipt key file must be an absolute path.');
 const h=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
 try{const st=await h.stat();if(!st.isFile()||st.size>4096||process.platform!=='win32'&&(st.mode&0o077))throw Error('Receipt key file must be a private regular file (mode 0600).');return decodeReceiptKey((await h.readFile()).toString('utf8'));}
 finally{await h.close();}
}
const mac=(key,body)=>createHmac('sha256',key).update(DOMAIN).update(canonicalJson(body)).digest();
export function createReceiptSigner({key,keyId}={}){
 if(!Buffer.isBuffer(key)||key.length<32)throw Error('Receipt signing requires a key of at least 32 bytes.');
 const secret=Buffer.from(key),id=keyId??receiptKeyId(secret);
 if(typeof id!=='string'||!/^[A-Za-z0-9._-]{1,64}$/.test(id))throw Error('Invalid receipt key ID.');
 const signer={keyId:id,alg:'HMAC-SHA256',sign(payload){const body={format:RECEIPT_FORMAT,version:RECEIPT_VERSION,alg:'HMAC-SHA256',keyId:id,payload:{...payload,nonce:randomBytes(16).toString('hex'),issuedAt:new Date().toISOString()}};return {...body,mac:mac(secret,body).toString('base64url')};}};
 Object.defineProperty(signer,'toJSON',{value:()=>({keyId:id,alg:'HMAC-SHA256'})});
 return Object.freeze(signer);
}
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype;
// Consumers: pass {keys:{[keyId]:Buffer}} (or {key, keyId?}); optional expect {session,subject,commandIndex}, freshness window.
// Returns the verified payload. Replay protection (nonce uniqueness) is the consumer's responsibility.
export function verifyUsageReceipt(receipt,{key,keyId,keys,expect={},now=Date.now(),maxAgeMs,maxFutureMs=60000}={}){
 if(!plain(receipt)||Object.keys(receipt).sort().join(',')!=='alg,format,keyId,mac,payload,version'||receipt.format!==RECEIPT_FORMAT||receipt.version!==RECEIPT_VERSION||receipt.alg!=='HMAC-SHA256'||typeof receipt.keyId!=='string'||typeof receipt.mac!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(receipt.mac)||!plain(receipt.payload))throw Error('Malformed usage receipt.');
 const secret=keys?(Object.hasOwn(keys,receipt.keyId)?keys[receipt.keyId]:undefined):Buffer.isBuffer(key)&&(keyId??receiptKeyId(key))===receipt.keyId?key:undefined;
 if(!Buffer.isBuffer(secret)||secret.length<32)throw Error('Unknown receipt key.');
 const {mac:given,...body}=receipt,expected=mac(secret,body),actual=Buffer.from(given,'base64url');
 if(actual.length!==expected.length||actual.toString('base64url')!==given||!timingSafeEqual(actual,expected))throw Error('Receipt signature mismatch.');
 const p=body.payload,issued=Date.parse(p.issuedAt);
 if(typeof p.nonce!=='string'||!/^[a-f0-9]{32}$/.test(p.nonce)||!Number.isFinite(issued))throw Error('Malformed usage receipt.');
 if(issued>now+maxFutureMs||maxAgeMs!==undefined&&issued<now-maxAgeMs)throw Error('Receipt outside freshness window.');
 for(const k of ['session','subject','commandIndex'])if(expect[k]!==undefined&&p.binding?.[k]!==expect[k])throw Error('Receipt binding mismatch: '+k+'.');
 return structuredClone(p);
}
