// 韓文關鍵字被官方拒絕（search_too_broad）時：換成中文關鍵字再查；對不到就回拒絕，不重試
import { marketFetch, historyFetch, zhTermForKo } from '../src/market.js';
const dict = { ids: new Map(), ko: new Map([['전골 한 상자', '一箱壽喜鍋']]), zh: new Map([['一箱壽喜鍋', '전골 한 상자'], ['水的水晶碎片', '물의 크리스탈의 조각'], ['火的水晶碎片', '불의 크리스탈의 조각'], ['紅帽', '빨간 모자'], ['藍靴', '파란 모자 신발']]) };
const run = async (fn, q) => {
  const calls = []; let refused = null; const broad = new Set();
  const x = { cfg: { upstream_market: 'https://m/', upstream_history: 'https://h/', market_max_pages: 15 }, dict, learn: async () => {},
    refused: () => refused, clearRefused: () => { refused = null; }, refuse: e => { refused = e; }, isBroad: k => broad.has(k), setBroad: k => broad.add(k),
    fetchPages: async (u, pages) => { const s = new URL(u(pages[0])).searchParams.get('search'); calls.push(s);
      if (/[가-힣]/.test(s)) { refused = 'search_too_broad'; return [{}, pages]; }
      return [{ 1: { page: 1, perPage: 20, totalFiltered: 1, stalls: [{ cdkey: 'a', name: 's', expires: null }], itemsByCd: { a: [{ ITEM_TRUENAME: '전골 한 상자', ITEM_UNIQUECODE: 'u1', price: 5, pricetype: 0 }] }, petsByCd: {}, logs: [] } }, []]; } };
  const d1 = await fn(x, q); const n1 = calls.length; refused = null; const d2 = await fn(x, q);
  return { d: d1, calls, second: calls.length - n1, refused, d2 };
};
let bad = 0; const ok = (n, c, v = '') => { if (!c) bad++; console.log((c ? '✓ ' : '✗ ') + n, v); };
ok('完整韓文名 → 中文名', zhTermForKo(dict, '전골 한 상자') === '一箱壽喜鍋');
ok('部分韓文 → 共同的中文', zhTermForKo(dict, '크리스탈') === '的水晶碎片', zhTermForKo(dict, '크리스탈'));
ok('沒有共同中文 → 空', zhTermForKo(dict, '모자') === '');
let r = await run((x, q) => marketFetch(x, q, 'all', false, null, 'ko'), '전골 한 상자');
ok('查價：換成中文後查到', r.d?.items?.length === 1 && r.d.items[0].n === '一箱壽喜鍋' && r.d.items[0].kn === '전골 한 상자', r.calls.join(' → '));
ok('第二次不再問官方韓文', r.second === 1 && !!r.d2);
r = await run((x, q) => marketFetch(x, q, 'all', false, null, 'ko'), '모자');
ok('查價：換不到就回拒絕，只問 1 次', r.d === null && r.refused === 'search_too_broad' && r.calls.length === 1);
r = await run((x, q) => historyFetch(x, q, 'all', 2, '30d', 'ko'), '전골 한 상자');
ok('成交紀錄：換成中文後有回應', r.d?.ok === true, r.calls.join(' → '));
console.log(bad ? `${bad} 項失敗` : '全部通過'); process.exit(bad ? 1 : 0);
