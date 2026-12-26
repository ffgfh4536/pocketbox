// 短信发送。配置了阿里云短信的 4 个环境变量就走阿里云，否则是测试模式：验证码只打印到服务端日志（pm2 logs），不发短信。
//   ALIYUN_ACCESS_KEY_ID / ALIYUN_ACCESS_KEY_SECRET  —— 建议用只授权了短信发送权限的 RAM 子账号
//   ALIYUN_SMS_SIGN_NAME                             —— 已审核通过的短信签名
//   ALIYUN_SMS_TEMPLATE_CODE                         —— 已审核通过的验证码模板，模板变量名为 code
import crypto from 'node:crypto';

const cfg = {
  id: process.env.ALIYUN_ACCESS_KEY_ID,
  secret: process.env.ALIYUN_ACCESS_KEY_SECRET,
  sign: process.env.ALIYUN_SMS_SIGN_NAME,
  template: process.env.ALIYUN_SMS_TEMPLATE_CODE,
};

export const smsMode = cfg.id && cfg.secret && cfg.sign && cfg.template ? 'aliyun' : 'dev';

// 阿里云 RPC 风格接口要求的编码：在 encodeURIComponent 基础上再编码 !'()*
const pctEncode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// 阿里云 POP 签名（SignatureVersion 1.0, HMAC-SHA1）
export function signParams(params, secret, method = 'GET') {
  const canonical = Object.keys(params).sort().map((k) => `${pctEncode(k)}=${pctEncode(params[k])}`).join('&');
  const stringToSign = `${method}&${pctEncode('/')}&${pctEncode(canonical)}`;
  return crypto.createHmac('sha1', `${secret}&`).update(stringToSign).digest('base64');
}

async function sendAliyun(phone, code) {
  const params = {
    AccessKeyId: cfg.id,
    Action: 'SendSms',
    Format: 'JSON',
    PhoneNumbers: phone,
    RegionId: 'cn-hangzhou',
    SignName: cfg.sign,
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: crypto.randomUUID(),
    SignatureVersion: '1.0',
    TemplateCode: cfg.template,
    TemplateParam: JSON.stringify({ code }),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    Version: '2017-05-25',
  };
  params.Signature = signParams(params, cfg.secret);
  const qs = Object.entries(params).map(([k, v]) => `${pctEncode(k)}=${pctEncode(v)}`).join('&');
  const resp = await fetch(`https://dysmsapi.aliyuncs.com/?${qs}`, { signal: AbortSignal.timeout(10000) });
  const data = await resp.json().catch(() => ({}));
  if (data.Code !== 'OK') {
    console.error(`[SMS] 阿里云发送失败 ${phone.slice(0, 3)}****${phone.slice(-4)}: ${data.Code} ${data.Message}`);
    throw new Error('短信发送失败，请稍后再试');
  }
}

export async function sendCode(phone, code) {
  if (smsMode === 'aliyun') return sendAliyun(phone, code);
  console.log(`[SMS 测试模式] ${phone} 的验证码：${code}`);
}
