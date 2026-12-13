// 共用：名稱正規化、JSON 輸出（ETag／304）。對應 static/api/_lib.php
import { phpTrim } from './php.js';

/** 名稱正規化：全形轉半形（NFKC）、統一括號、簡體「药」→「藥」 */
export function normName(s) {
  s = String(s).normalize('NFKC');
  s = s.replace(/［/g, '[').replace(/【/g, '[').replace(/］/g, ']').replace(/】/g, ']').replace(/　/g, ' ').replace(/药/g, '藥');
  return phpTrim(s.replace(/\s+/gu, ' '));
}
export function stripBr(s) { return normName(s).replace(/^\[(.*)\]$/u, '$1'); }
export function nameMatch(name, q, exact) {
  const a = stripBr(name), b = stripBr(q);
  return exact ? a === b : (b === '' || a.includes(b));
}

/** JSON 文字（PHP json_encode 加 UNESCAPED_UNICODE、UNESCAPED_SLASHES） */
export function jsonText(data) { return JSON.stringify(data); }

async function md5hex(s) {
  const buf = await crypto.subtle.digest('MD5', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 輸出 JSON（附 ETag，相同內容回 304），同 PHP json_out。
 * @param {Request|null} req 用來讀 If-None-Match
 * @param {string} [bodyText] 已經組好的 JSON 文字（批次查價用，省一次序列化）；ETag 一律算「去掉 age 之後」的內容
 */
export async function jsonOut(req, data, code = 200, maxAge = 0, bodyText = null) {
  let body = bodyText ?? jsonText(data);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex',
    'Cache-Control': maxAge > 0 && code === 200 ? `public, max-age=${maxAge}, stale-while-revalidate=30` : 'no-store',
  };
  let etagSrc = body;
  if (data && typeof data === 'object' && !Array.isArray(data) && 'age' in data) {
    const { age, ...rest } = data; etagSrc = jsonText(rest);
  }
  const etag = '"' + (await md5hex(etagSrc)).slice(0, 20) + '"';
  headers.ETag = etag;
  const inm = (req?.headers.get('If-None-Match') || '').trim();
  if (code === 200 && inm === etag) return new Response(null, { status: 304, headers });
  return new Response(body, { status: code, headers });
}
export const fail = (req, msg, code = 400) => jsonOut(req, { ok: false, error: msg }, code);

/** PHP 的 $_GET：n[]=a&n[]=b 變陣列，同名參數取最後一個 */
export function phpGet(url) {
  const out = {};
  for (const [k, v] of url.searchParams) {
    const m = /^([^\[]+)\[([^\]]*)\]$/.exec(k);
    if (m) {
      if (!Array.isArray(out[m[1]]) && (typeof out[m[1]] !== 'object' || out[m[1]] === null)) out[m[1]] = m[2] === '' ? [] : {};
      const o = out[m[1]];
      if (Array.isArray(o) && m[2] === '') o.push(v);
      else if (Array.isArray(o)) { const obj = Object.assign({}, o); obj[m[2]] = v; out[m[1]] = obj; }
      else o[m[2] === '' ? Object.keys(o).length : m[2]] = v;
    } else out[k] = v;
  }
  return out;
}
