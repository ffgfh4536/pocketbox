// 小应用联网转发用的请求：只连公网地址。
// 检查放在真正建立连接的那一刻（自定义 lookup），域名先解析成公网、连接时又变成内网的办法绕不过去。
import dns from 'node:dns';
import net from 'node:net';
import { Agent, fetch } from 'undici';

const blocked = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(ip, bits, 'ipv4');
const publicV6 = new net.BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
// 这几段里面能包着 IPv4 地址（6to4、Teredo），一律不放行
for (const [ip, bits] of [['2002::', 16], ['2001::', 32], ['2001:db8::', 32]]) blocked.addSubnet(ip, bits, 'ipv6');

export function isPublicIp(ip) {
  if (net.isIPv4(ip)) return !blocked.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return publicV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
  return false;
}

const denied = () => new Error('不允许访问内网地址');
function lookup(host, opts, cb) {
  dns.lookup(host, { ...opts, all: true }, (err, list) => {
    if (err) return cb(err);
    if (!list.length || list.some((r) => !isPublicIp(r.address))) return cb(denied());
    return opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
  });
}

const agent = new Agent({ connect: { lookup } });

// 和 fetch 用法一样，但只连得上公网
export async function guardedFetch(target, opts = {}) {
  // 直接写 IP 的地址不经过 lookup，先查一遍
  const host = new URL(target).hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !isPublicIp(host)) throw denied();
  try { return await fetch(target, { ...opts, dispatcher: agent }); } catch (e) { throw e.cause?.message ? new Error(e.cause.message) : e; }
}

// 返回 { status, ok, contentType, body, bytes }；不跟随跳转，响应超过 maxBytes 就中断
export async function publicFetch(target, { method = 'GET', headers = {}, body, timeout = 15000, maxBytes = 2 * 1024 * 1024 } = {}) {
  const resp = await guardedFetch(target, {
    method, headers, body: body == null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(timeout),
  });
  const chunks = [];
  let bytes = 0;
  for await (const c of resp.body || []) {
    bytes += c.length;
    if (bytes > maxBytes) throw new Error('响应超过 2MB'); // 跳出循环时连接会一起关掉
    chunks.push(c);
  }
  return { status: resp.status, ok: resp.ok, contentType: resp.headers.get('content-type'), body: Buffer.concat(chunks).toString('utf8'), bytes };
}
