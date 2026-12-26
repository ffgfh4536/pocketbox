// 手机 ↔ 电脑端到端加密（电脑 Claude 用）。
// 配对码只存在用户的电脑（helper/pc-secret.json）和手机（掌盒 App 本地）上，服务器只转发密文：读不到内容，也伪造不了指令。
// AES-256-GCM，密钥由配对码经 HKDF-SHA256 派生；每段密文绑定用途和消息 id（附加数据 aad），换个 id 重放会解密失败。
// public/app.js 里有一份同样算法的浏览器实现，两边要保持一致。
import { webcrypto } from 'node:crypto';

const subtle = webcrypto.subtle;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32，去掉易混的 I L O U
const SALT = new TextEncoder().encode('pocketbox-pc-e2e-v1');

export const newSecret = () => webcrypto.getRandomValues(new Uint8Array(16));

// 16 字节 → 26 位配对码，每 4 位一组
export function encodeCode(bytes) {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out.match(/.{1,4}/g).join('-');
}

export function decodeCode(code) {
  const s = String(code).toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (s.length !== 26) throw new Error('配对码应为 26 位');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of s) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) throw new Error('配对码里有无效字符');
    value = (value << 5) | v; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out.slice(0, 16));
}

export async function deriveKey(secret) {
  const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: new Uint8Array() }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// 配对码的指纹（前 8 位十六进制），两端显示出来方便核对是不是同一个配对
export async function fingerprint(secret) {
  const h = new Uint8Array(await subtle.digest('SHA-256', secret));
  return [...h.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function encrypt(key, obj, aad) {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) }, key, new TextEncoder().encode(JSON.stringify(obj))));
  const all = new Uint8Array(iv.length + ct.length);
  all.set(iv); all.set(ct, iv.length);
  return Buffer.from(all).toString('base64');
}

export async function decrypt(key, b64, aad) {
  const all = new Uint8Array(Buffer.from(String(b64), 'base64'));
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12), additionalData: new TextEncoder().encode(aad) }, key, all.slice(12));
  return JSON.parse(new TextDecoder().decode(pt));
}
