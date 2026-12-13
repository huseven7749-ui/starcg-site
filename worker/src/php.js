// PHP 相容小工具：讓改寫後的行為和 static/api/*.php 一模一樣（字串長度以「字」計、(int) 轉型、trim 範圍…）

/** PHP trim() 預設只去掉這幾個字元（JS 的 trim 會連全形空白一起去掉） */
export function phpTrim(s) {
  return String(s).replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');
}
/** mb_strlen */
export function mbLen(s) { let n = 0; for (const _ of String(s)) n++; return n; }
/** mb_substr($s, $start, $len) */
export function mbSub(s, start, len) {
  const a = Array.from(String(s));
  return a.slice(start, len === undefined ? undefined : start + len).join('');
}
/** (int) 轉型 */
export function toInt(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : 0;
  if (typeof v === 'string') {
    const m = /^[ \t\n\r\v\f]*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(v);
    if (!m) return 0;
    const n = Number(m[1]);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  if (Array.isArray(v)) return v.length ? 1 : 0;
  if (typeof v === 'object') return 1;
  return 0;
}
/** (float) 轉型 */
export function toFloat(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const m = /^[ \t\n\r\v\f]*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(v);
    return m ? Number(m[1]) : 0;
  }
  return toInt(v);
}
/** (string) 轉型 */
export function toStr(v) {
  if (v === null || v === undefined || v === false) return '';
  if (v === true) return '1';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  if (typeof v === 'object') return 'Array';
  return String(v);
}
/** is_numeric */
export function isNumeric(v) {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'string') return false;
  return /^[ \t\n\r\v\f]*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[ \t\n\r\v\f]*$/.test(v);
}
/** isset($a[$k])：存在而且不是 null */
export const isset = (a, k) => a != null && typeof a === 'object' && a[k] !== undefined && a[k] !== null;
/** PHP 的「是陣列」（JSON 的物件或陣列都算） */
export const isArr = v => v !== null && typeof v === 'object';
/** foreach ($x as $k => $v)：陣列或物件都能走；不是陣列就當空的 */
export function entries(x) {
  if (Array.isArray(x)) return x.map((v, i) => [i, v]);
  if (isArr(x)) return Object.entries(x);
  return [];
}
export const vals = x => entries(x).map(e => e[1]);
/** PHP 的真假（'' '0' 0 null [] 都是假） */
export function truthy(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '' || v === '0') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}
/** $a ?: $b */
export const elvis = (a, b) => (truthy(a) ? a : b);
/** rawurlencode（http_build_query 的 PHP_QUERY_RFC3986） */
export function rawurlencode(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
export function buildQuery(obj) {
  return Object.entries(obj).map(([k, v]) => rawurlencode(k) + '=' + rawurlencode(toStr(v))).join('&');
}
/** round($x, $p) */
export function round(x, p = 0) {
  // PHP：先把乘開後的值修正成 15 位有效數字（消掉浮點誤差），再「遠離零」四捨五入
  const m = 10 ** p;
  const v = Number((Math.abs(x) * m).toPrecision(15));
  return (Math.sign(x) * Math.round(v)) / m;
}
export const now = () => Math.floor(Date.now() / 1000);
export const sleep = ms => new Promise(r => setTimeout(r, ms));
