// 價格提醒 PHP 版 vs Worker 版：同一串動作輪流打兩邊（各自用自己產生的開通碼、token），比 HTTP 狀態和 JSON 每個欄位
// 開通碼、token、會員 id、時間每次都不一樣，比之前先換成代號。
// 用法：node alerts-compare.mjs [PHP 網址] [Worker 網址]（兩邊的站長金鑰都要設成 localtestadminkey123）
const PHP = process.argv[2] || 'http://127.0.0.1:8090';
const WK = process.argv[3] || 'http://127.0.0.1:8787';
const ADMIN = 'localtestadminkey123';

async function run(base) {
  const S = { codes: [], ids: [], token: '', oldToken: '' };
  const call = async (body, method = 'POST') => {
    const r = await fetch(base + '/api/alerts.php', method === 'POST'
      ? { method, headers: { 'Content-Type': 'application/json', 'User-Agent': 'alerts-test' }, body: typeof body === 'string' ? body : JSON.stringify(body) }
      : { method });
    const t = await r.text();
    let j = null; try { j = JSON.parse(t); } catch {}
    return { status: r.status, cc: r.headers.get('cache-control'), json: j, txt: j ? '' : t.slice(0, 80) };
  };
  const steps = [];
  const step = async (name, fn) => { const r = await fn(); steps.push([name, r]); return r; };
  await step('GET 不收', () => call(null, 'GET'));
  await step('不是 JSON', () => call('{oops'));
  await step('站長金鑰錯', () => call({ action: 'admin_list', key: 'wrong-key-123456' }));
  await step('站長 名單（空）', () => call({ action: 'admin_list', key: ADMIN }));
  const nw = await step('站長 建 2 個開通碼', () => call({ action: 'admin_new', key: ADMIN, n: 2, label: ' 測試會員 ' }));
  S.codes = nw.json?.codes ?? []; S.ids = (nw.json?.members ?? []).map(m => m.id);
  await step('開通碼格式不對', () => call({ action: 'activate', code: 'abc', device: 'dev12345' }));
  await step('開通碼不存在', () => call({ action: 'activate', code: 'AAAA-BBBB-CCCC', device: 'dev12345' }));
  await step('裝置代碼不對', () => call({ action: 'activate', code: S.codes[0], device: 'x' }));
  let a = await step('開通（小寫、沒有連字號也可以）', () => call({ action: 'activate', code: (S.codes[0] || '').replace(/-/g, '').toLowerCase(), device: 'dev12345' }));
  S.oldToken = a.json?.token ?? '';
  await step('別台裝置開通 → 已綁定', () => call({ action: 'activate', code: S.codes[0], device: 'otherdev99' }));
  a = await step('同一台再開通（換新 token）', () => call({ action: 'activate', code: S.codes[0], device: 'dev12345' }));
  S.token = a.json?.token ?? '';
  await step('me', () => call({ action: 'me', token: S.token }));
  await step('舊 token 不能用', () => call({ action: 'me', token: S.oldToken }));
  await step('沒開通', () => call({ action: 'me', token: 'short' }));
  await step('存設定', () => call({ action: 'save', token: S.token, enabled: 1, discord: ' https://discord.com/api/webhooks/10000/xxxxxxxxxxxxxxxxxxxxxxxx ', email: 'test@example.com',
    items: [{ n: '水的水晶碎片', max: 900, c: 0 }, { n: '【硬皮靴】', max: '5000', c: 1, x: true }, { n: '', max: 1 }, { n: 'x', max: 0 }, { n: '　藥草　', max: 99999999999 }, { n: 'e', max: 1 }] }));
  await step('Webhook 格式不對', () => call({ action: 'save', token: S.token, discord: 'https://example.com/hook', items: [] }));
  await step('me（存好之後）', () => call({ action: 'me', token: S.token }));
  for (let i = 1; i <= 4; i++) await step(`測試通知 第 ${i} 次（第 4 次要被擋）`, () => call({ action: 'test', token: S.token }));
  await step('站長 停用第 2 個', () => call({ action: 'admin_revoke', key: ADMIN, id: S.ids[1], on: 1 }));
  await step('停用的開通碼不能開通', () => call({ action: 'activate', code: S.codes[1], device: 'dev12345' }));
  await step('站長 清 Email', () => call({ action: 'admin_clear_email', key: ADMIN, id: S.ids[0] }));
  await step('me（Email 清掉了）', () => call({ action: 'me', token: S.token }));
  await step('站長 解除裝置綁定', () => call({ action: 'admin_reset', key: ADMIN, id: S.ids[0] }));
  await step('解除後 token 失效', () => call({ action: 'me', token: S.token }));
  await step('站長 找不到會員', () => call({ action: 'admin_reset', key: ADMIN, id: 'nope' }));
  await step('不認識的動作', () => call({ action: 'zzz', key: ADMIN }));
  await step('站長 不認識的動作', () => call({ action: 'admin_zzz', key: ADMIN }));
  await step('站長 名單（最後）', () => call({ action: 'admin_list', key: ADMIN }));
  // 換代號
  const sub = v => {
    let s = JSON.stringify(v);
    S.codes.forEach((c, i) => { s = s.split(c).join(`CODE${i}`); });
    S.ids.forEach((c, i) => { s = s.split(c).join(`ID${i}`); });
    if (S.token) s = s.split(S.token).join('TOKEN');
    if (S.oldToken) s = s.split(S.oldToken).join('TOKEN0');
    // Worker 版 2026-12 起只發 Discord：不收也不回 email，比的時候兩邊都拿掉（Worker 有沒有漏出 email 在最後另外查）
    return JSON.parse(s, (k, x) => (k === 'email' ? undefined : ['created', 'boundAt', 'checkedAt'].includes(k) && typeof x === 'number' && x > 0 ? 'TIME' : x));
  };
  const leak = JSON.stringify(steps).includes('test@example.com');
  return Object.assign(steps.map(([n, r]) => [n, sub(r)]), { leak });
}

function diff(a, b, path, out, cnt) {
  if (a && typeof a === 'object' && b && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    if (Array.isArray(a) && a.length !== b.length) out.push(`${path}: 陣列長度 PHP ${a.length} / Worker ${b.length}`);
    for (const k of keys) {
      if (!(k in a)) { out.push(`${path}.${k}: PHP 沒有`); continue; }
      if (!(k in b)) { out.push(`${path}.${k}: Worker 沒有`); continue; }
      diff(a[k], b[k], `${path}.${k}`, out, cnt);
    }
    return;
  }
  cnt.n++;
  // PHP 的空陣列和空物件都是 []
  const empty = x => (Array.isArray(x) && !x.length) || (x && typeof x === 'object' && !Array.isArray(x) && !Object.keys(x).length);
  if (a !== b && !(empty(a) && empty(b))) out.push(`${path}: PHP ${JSON.stringify(a)?.slice(0, 80)} / Worker ${JSON.stringify(b)?.slice(0, 80)}`);
}

const A = await run(PHP), B = await run(WK);
let fields = 0, diffs = 0;
for (let i = 0; i < A.length; i++) {
  const out = [], cnt = { n: 0 };
  diff(A[i][1], B[i][1], '', out, cnt);
  fields += cnt.n; diffs += out.length;
  console.log(`${out.length ? '✗' : '✓'} ${A[i][0]}（${cnt.n} 欄，PHP ${A[i][1].status}${A[i][1].json?.error ? ' ' + A[i][1].json.error : ''}）`);
  out.slice(0, 8).forEach(d => console.log('    ' + d));
}
console.log(`${B.leak ? '✗' : '✓'} Worker 送了 email 也不會存、不會回`);
console.log(`\n價格提醒：${A.length} 個動作、${fields} 個欄位、${diffs} 處不同`);
