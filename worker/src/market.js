// 市場與成交紀錄：網址、整理成精簡格式。對應 static/api/_market.php（抓取、限流在 upstream.js 的 Durable Object 裡）
import { normName, stripBr, nameMatch } from './lib.js';
import { phpTrim, mbLen, mbSub, toInt, toFloat, toStr, isNumeric, isset, isArr, entries, vals, elvis, buildQuery, round, now } from './php.js';

const SC_ITEM_STATS = {
  ITEM_MODIFYATTACK: 'atk', ITEM_MODIFYDEFENCE: 'def', ITEM_MODIFYAGILITY: 'agi',
  ITEM_MODIFYMAGIC: 'spt', ITEM_MODIFYRECOVERY: 'rec', ITEM_MODIFYCRITICAL: 'crit',
  ITEM_MODIFYCOUNTER: 'ctr', ITEM_MODIFYHITRATE: 'hit', ITEM_MODIFYAVOID: 'avd',
  ITEM_MODIFYHP: 'hp', ITEM_MODIFYFORCEPOINT: 'mp', ITEM_ADM: 'matk', ITEM_RSS: 'mres',
};
const SC_ITEM_STATS_NEW = {
  attack: 'atk', defence: 'def', agility: 'agi', spirit: 'spt', recovery: 'rec',
  critical: 'crit', counter: 'ctr', hit_rate: 'hit', avoid: 'avd',
  hp: 'hp', mp: 'mp', magic_attack: 'matk', magic_resist: 'mres',
};
const SC_ITEM_RES = {
  ITEM_POISON: 'poison', ITEM_SLEEP: 'sleep', ITEM_STONE: 'stone',
  ITEM_DRUNK: 'drunk', ITEM_CONFUSION: 'confusion', ITEM_AMNESIA: 'amnesia',
};

export function marketUrl(cfg, type, exact, page, q, lang = 'zh') {
  const p = { ajax: 1, type, server: 'all', exact: exact ? 1 : 0, page, search: q };
  if (lang === 'ko') p.lang = 'ko';
  return cfg.upstream_market + '?' + buildQuery(p);
}
export function historyUrl(cfg, type, page, q, range = '30d', lang = 'zh') {
  const p = { ajax: 1, type, page, search: q, range };
  if (lang === 'ko') p.lang = 'ko';
  return cfg.upstream_history + '?' + buildQuery(p);
}

/** 欄位不分大小寫取值（PHP pick） */
export function pick(a, keys) {
  if (!isArr(a)) return null;
  for (const k of keys) if (isset(a, k) && a[k] !== '') return a[k];
  const lower = {};
  for (const [k, v] of Object.entries(a)) { const lk = k.toLowerCase(); if (!(lk in lower)) lower[lk] = v; }
  for (const k of keys) { const lk = k.toLowerCase(); if (isset(lower, lk) && lower[lk] !== '') return lower[lk]; }
  return null;
}

/** 台灣時間字串 → Unix 秒 */
export function twTime(s) {
  if (!s || typeof s !== 'string') return null;
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d))?/.exec(s);
  if (!m) return null;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 8, +m[5], +(m[6] ?? 0)) / 1000);
}

/** 送給官方搜尋的關鍵字：只送最長一段不含括號、標點的文字 */
export function upstreamTerm(q) {
  const parts = q.split(/[\[\]()（）【】［］<>《》「」『』:：,，·・\/\s+~～]+/u).filter(x => x !== '');
  parts.sort((a, b) => mbLen(b) - mbLen(a));
  return parts[0] ?? q;
}

/** 官方成交紀錄的一筆 log → 精簡格式 */
export function parseLog(l) {
  const id = l.id ?? null;
  let name = phpTrim(toStr(l.item_name ?? ''));
  let qty = Math.max(1, toInt(l.qty ?? 1));
  if (name === '') {
    const buff = toStr(l.buff ?? '');
    const m = /購買(\d+)個[:：]\s*(.+)$/u.exec(buff);
    if (m) { qty = Math.max(1, toInt(m[1])); name = phpTrim(m[2]); }
    else name = phpTrim(buff.replace(/^.*?[:：]/u, ''));
  }
  if (name === '') return null;
  const c = toInt(l.pricetype ?? 0);
  let p;
  if (isset(l, 'unit_gross_price')) p = toInt(l.unit_gross_price);
  else if (isset(l, 'gross_price')) p = Math.ceil(toInt(l.gross_price) / qty);
  else {
    const fee = c === 1 ? 0.94 : 0.9;
    const net = isset(l, 'unit_price') ? toFloat(l.unit_price) : toFloat(l.price ?? 0) / qty;
    p = Math.ceil(net / fee);
  }
  let t = toInt(l.ts ?? l.time ?? 0);
  if (t <= 0) t = twTime(l.time_text ?? null) ?? 0;
  return { id: id !== null ? toInt(id) : null, t, n: name, q: qty, p, c };
}

// ───── 中韓名稱對照 ─────
const HAN = /[㐀-鿿豈-﫿]/u;
export function dictPairOk(zh, ko) {
  if (zh === '' || ko === '' || mbLen(ko) > 60) return false;
  if (ko.includes('**') || ko.includes('---') || ko.includes('\n')) return false;
  const core = ko.replace(/\[[優良普]\]$/u, '');
  return !HAN.test(core);
}
export function dictRevOk(zh, ko) {
  return dictPairOk(zh, ko) || (zh !== '' && mbLen(ko) <= 60 && ko.includes(zh));
}
/** dict：{ids: Map, ko: Map, zh: Map} */
export function dictZh(dict, id, ko) {
  const core = stripBr(ko);
  const zh = toStr(elvis(dict.ko.get(core) ?? '', id ? (dict.ids.get(String(id)) ?? '') : ''));
  return zh !== '' && core !== ko ? `[${zh}]` : zh;
}
export function dictKo(dict, zh) {
  const core = stripBr(zh);
  const ko = toStr(dict.zh.get(core) ?? '');
  return ko !== '' && core !== zh ? `[${ko}]` : ko;
}

/**
 * 官方嫌韓文關鍵字範圍太大（連完整道具名都可能被拒）時，改用中韓對照換成中文關鍵字。
 * 完整名稱對得到就用那個中文名；否則看對照裡所有符合的道具，中文名有沒有共同的一段（至少 2 個字）。
 */
export function zhTermForKo(dict, q) {
  const b = stripBr(q);
  if (b === '') return '';
  const hit = toStr(dict.ko.get(b) ?? '');
  if (hit !== '') return upstreamTerm(hit);
  const names = [];
  for (const [zh, ko] of dict.zh) if (stripBr(toStr(ko)).includes(b)) names.push(zh);
  if (!names.length) return '';
  const s = [...names.reduce((a, c) => (c.length < a.length ? c : a))];
  for (let len = s.length; len >= 2; len--) for (let i = 0; i + len <= s.length; i++) {
    const part = s.slice(i, i + len).join('');
    if (names.every(n => n.includes(part))) return upstreamTerm(part);
  }
  return '';
}
const hasHangul = s => /\p{Script=Hangul}/u.test(s);
/** 抓第 1 頁；韓文關鍵字被官方拒絕時換成中文關鍵字再抓一次。回傳 [第 1 頁的結果, 實際用的關鍵字, 有沒有換] */
async function firstPage(x, kind, urlOf, term, q, lang) {
  // 韓文名稱本來就有空格：整個詞組送出去（只切括號標點）。照中文的方式只送最長一段，範圍會變大而被官方拒絕
  if (lang === 'ko' && hasHangul(q)) term = q.split(/[\[\]()（）【】［］<>《》「」『』:：,，·・\/+~～]+/u).map(s => s.trim()).filter(Boolean).sort((a, b) => mbLen(b) - mbLen(a))[0] ?? term;
  const ko = lang === 'ko' && hasHangul(term), key = kind + '|' + term;
  if (!(ko && x.isBroad?.(key))) {
    const [first] = await x.fetchPages(p => urlOf(p, term), [1]);
    if (first[1] || !ko || !x.refused?.()) return [first, term, false];
    x.setBroad(key);
  }
  const alt = zhTermForKo(x.dict, q);
  if (alt === '') { x.refuse('search_too_broad'); return [{}, term, false]; }
  x.clearRefused();
  const [first] = await x.fetchPages(p => urlOf(p, alt), [1]);
  return [first, alt, true];
}

function koAllKnown(dict, pagesData) {
  for (const d of vals(pagesData)) {
    for (const its of vals(d.itemsByCd ?? [])) for (const it of vals(its)) {
      if (!isArr(it)) continue;
      const n = phpTrim(toStr(it.ITEM_TRUENAME ?? it.ITEM_FIRSTNAME ?? ''));
      if (n !== '' && dictZh(dict, toInt(it.ITEM_ID ?? 0) || null, n) === '') return false;
    }
    for (const pts of vals(d.petsByCd ?? [])) for (const pt of vals(pts)) {
      if (!isArr(pt)) continue;
      const n = phpTrim(toStr(pick(pt, ['Name', 'name', 'PET_NAME']) ?? ''));
      if (n !== '' && dictZh(dict, null, n) === '') return false;
    }
  }
  return true;
}

const pagesSorted = obj => Object.keys(obj).map(Number).sort((a, b) => a - b);
const range = (a, b) => { const r = []; for (let i = a; i <= b; i++) r.push(i); return r; };

/**
 * 從官方抓取市場資料並整理（PHP market_fetch）
 * @param x {cfg, dict, fetchPages(urlOf, pages) → [got{page:data}, failed[]], learn(pairs)}
 */
export async function marketFetch(x, q, type, exact, maxPagesOverride = null, lang = 'zh') {
  const { cfg, dict } = x;
  const t0 = Date.now();
  const term0 = q === '' ? '' : upstreamTerm(q);
  let upExact = exact && term0 === q;
  let [first, term, swapped] = await firstPage(x, 'm', (p, w) => marketUrl(cfg, type, upExact && w === term0, p, w, lang), term0, q, lang);
  if (!first[1]) return null;
  if (swapped) upExact = false;
  if (upExact && toInt(first[1].totalFiltered ?? 0) === 0) {
    upExact = false;
    [first] = await x.fetchPages(p => marketUrl(cfg, type, false, p, term, lang), [1]);
    if (!first[1]) return null;
  }
  const p1 = first[1];
  const perPage = Math.max(1, toInt(p1.perPage ?? 20));
  const total = Math.max(0, toInt(p1.totalFiltered ?? 0));
  const pagesTotal = Math.max(1, Math.ceil(total / perPage));
  const maxPages = maxPagesOverride ?? toInt(cfg.market_max_pages ?? 25);
  const pagesWanted = Math.min(pagesTotal, maxPages);
  const pagesData = { 1: p1 };
  let failed = [];
  if (pagesWanted > 1) {
    const [more, f] = await x.fetchPages(p => marketUrl(cfg, type, upExact, p, term, lang), range(2, pagesWanted));
    for (const k of Object.keys(more)) if (!(k in pagesData)) pagesData[k] = more[k];
    failed = f;
  }
  const order = pagesSorted(pagesData);
  // 韓文模式：同樣的頁再抓一次中文版，配對中文名
  const zhUc = new Map(), zhIdx = new Map(), zhPet = new Map(); const learn = [];
  if (lang === 'ko' && !/\p{Script=Hangul}/u.test(term) && !koAllKnown(dict, order.map(k => pagesData[k]))) {
    const [zhPages] = await x.fetchPages(p => marketUrl(cfg, type, upExact, p, term, 'zh'), order);
    for (const pn of pagesSorted(zhPages)) {
      const d = zhPages[pn];
      for (const [cd, its] of entries(d.itemsByCd ?? [])) for (const [i, it] of entries(its)) {
        if (!isArr(it)) continue;
        const n = phpTrim(toStr(it.ITEM_TRUENAME ?? it.ITEM_FIRSTNAME ?? '')); if (n === '') continue;
        const uc = toStr(it.ITEM_UNIQUECODE ?? ''); if (uc !== '') zhUc.set(uc, n);
        zhIdx.set(`${pn}|${cd}|${i}`, n);
      }
      for (const [cd, pts] of entries(d.petsByCd ?? [])) for (const [i, pt] of entries(pts)) {
        if (!isArr(pt)) continue;
        const n = phpTrim(toStr(pick(pt, ['Name', 'name', 'PET_NAME']) ?? '')); if (n !== '') zhPet.set(`${pn}|${cd}|${i}`, n);
      }
    }
  }

  const tnow = now();
  const stalls = [], stallIdx = new Map(), items = [], pets = [], seenItem = new Set(), seenStall = new Set();
  let expired = 0;
  for (const pn of order) {
    const d = pagesData[pn];
    const itemsBy = isArr(d.itemsByCd) ? d.itemsByCd : [];
    const petsBy = isArr(d.petsByCd) ? d.petsByCd : [];
    for (const st of vals(d.stalls ?? [])) {
      const cd = toStr(st?.cdkey ?? '');
      if (cd === '' || seenStall.has(cd)) continue;
      seenStall.add(cd);
      const exp = twTime(st.expires ?? null);
      if (exp !== null && exp < tnow) { expired++; continue; }
      const matched = [];
      for (const [ii, it] of entries(itemsBy[cd] ?? [])) {
        if (!isArr(it)) continue;
        let name = phpTrim(toStr(it.ITEM_TRUENAME ?? it.ITEM_FIRSTNAME ?? ''));
        if (name === '') continue;
        const uc = toStr(it.ITEM_UNIQUECODE ?? '');
        let kn = '';
        if (lang === 'ko') {
          kn = name;
          const zn = elvis(elvis(uc !== '' ? (zhUc.get(uc) ?? '') : '', zhIdx.get(`${pn}|${cd}|${ii}`) ?? ''), dictZh(dict, toInt(it.ITEM_ID ?? 0) || null, kn));
          if (zn !== '') { learn.push([toInt(it.ITEM_ID ?? 0) || null, zn, kn]); name = zn; }
        }
        if (!nameMatch(name, q, exact) && !(kn !== '' && nameMatch(kn, q, exact))) continue;
        const dk = uc !== '' ? `u:${uc}` : `c:${cd}:${matched.length}:${name}:${toStr(it.price ?? '')}`;
        if (seenItem.has(dk)) continue;
        seenItem.add(dk);
        const row = { n: name, id: toInt(it.ITEM_ID ?? 0), p: toInt(it.price ?? 0), c: toInt(it.pricetype ?? 0),
          q: Math.max(1, toInt(it.ITEM_REMAIN ?? 1)), lv: toInt(it.ITEM_LEVEL ?? 0) };
        const im = toInt(it.ITEM_BASEIMAGENUMBER ?? 0);
        if (im > 0) row.im = im;
        if (isset(it, 'ITEM_TYPE')) row.ty = toInt(it.ITEM_TYPE);
        if (kn !== '') row.kn = kn;
        const dmax = toInt(it.ITEM_MAXDURABILITY ?? 0);
        if (dmax > 0) row.d = [toInt(it.ITEM_DURABILITY ?? 0), dmax];
        const st2 = {};
        for (const [src, k] of Object.entries(SC_ITEM_STATS)) { const v = toInt(it[src] ?? 0); if (v !== 0) st2[k] = v; }
        for (const [src, v] of entries(isArr(it.stats) ? it.stats : (it.stats == null ? [] : [it.stats]))) {
          const k = SC_ITEM_STATS_NEW[src] ?? null;
          if (k === null || !isNumeric(v) || toFloat(v) == 0) continue;
          const f = toFloat(v);
          st2[k] = f === Math.trunc(f) ? Math.trunc(f) : round(f, 2);
        }
        if (Object.keys(st2).length) row.st = st2;
        if ((it.stats_mode ?? '') === 'multiplier') row.sm = 1;
        const rs = {};
        for (const [src, k] of Object.entries(SC_ITEM_RES)) { const v = toInt(it[src] ?? 0); if (v !== 0) rs[k] = v; }
        if (Object.keys(rs).length) row.rs = rs;
        const arg = toStr(it.ITEM_ARGUMENT ?? '');
        if (arg !== '') row.arg = mbSub(arg, 0, 60);
        matched.push(['item', row]);
      }
      for (const [pi, pet] of entries(petsBy[cd] ?? [])) {
        if (!isArr(pet)) continue;
        let name = phpTrim(toStr(pick(pet, ['Name', 'name', 'PET_NAME']) ?? ''));
        if (name === '') continue;
        let kn = '';
        if (lang === 'ko') {
          kn = name;
          const zn = elvis(zhPet.get(`${pn}|${cd}|${pi}`) ?? '', dictZh(dict, null, kn));
          if (zn !== '') { learn.push([null, zn, kn]); name = zn; }
        }
        if (!nameMatch(name, q, exact) && !(kn !== '' && nameMatch(kn, q, exact))) continue;
        const row = { n: name, p: toInt(pet.price ?? 0), c: toInt(pet.pricetype ?? 0),
          lv: toInt(pick(pet, ['Lv', 'lv', 'Level']) ?? 1), tr: toInt(pick(pet, ['Trans', 'trans']) ?? 0),
          sl: toInt(pick(pet, ['Slot', 'slot']) ?? 0) };
        if (kn !== '') row.kn = kn;
        const ap = pick(pet, ['AllocPoint', 'allocPoint']);
        const pa = pick(pet, ['PetAllocPoint', 'petAllocPoint', 'PetRandAllocPoint', 'petRandAllocPoint']);
        if (ap !== null) row.ap = toInt(toStr(ap).replaceAll(',', ''));
        if (pa !== null) row.pa = toInt(toStr(pa).replaceAll(',', ''));
        if (isset(pet, 'Tribe') && isNumeric(pet.Tribe)) row.tb = toInt(pet.Tribe);
        if (toInt(pet.MasterLv ?? 0) > 0) row.ml = toInt(pet.MasterLv);
        const el = ['Earth', 'Water', 'Fire', 'Wind'].map(e => toInt(pet['Attrib_' + e] ?? 0));
        if (el.reduce((a, b) => a + b, 0) > 0) row.el = el;
        matched.push(['pet', row]);
      }
      if (!matched.length) continue;
      if (!stallIdx.has(cd)) {
        stallIdx.set(cd, stalls.length);
        stalls.push({ n: toStr(st.name ?? ''), sv: isset(st, 'server') ? toInt(st.server) : null,
          x: isset(st, 'x') ? toInt(st.x) : null, y: isset(st, 'y') ? toInt(st.y) : null,
          loc: toStr(st.coords ?? ''), exp: toStr(st.expires ?? '') });
      }
      for (const [kind, row] of matched) {
        const r = { s: stallIdx.get(cd), ...row };
        if (kind === 'item') items.push(r); else pets.push(r);
      }
    }
  }
  if (learn.length) await x.learn(learn);
  const fetched = order.length;
  return {
    ok: true, q, type, exact: exact ? 1 : 0, lang,
    fetchedAt: now(), tookMs: Date.now() - t0,
    pages: { fetched, total: pagesTotal, failed: [...failed] },
    totalStalls: total, receivedStalls: seenStall.size, expiredStalls: expired,
    truncated: pagesTotal > maxPages,
    complete: !failed.length && pagesTotal <= maxPages,
    stalls, items, pets,
  };
}

/** 成交紀錄（PHP history_fetch） */
export async function historyFetch(x, q, type, pages, range_ = '30d', lang = 'zh') {
  const { cfg, dict } = x;
  const t0 = Date.now();
  const [first, hq] = await firstPage(x, 'h', (p, w) => historyUrl(cfg, type, p, w, range_, lang), upstreamTerm(q), q, lang);
  if (!first[1]) return null;
  const p1 = first[1];
  const perPage = Math.max(1, toInt(p1.perPage ?? 50));
  const total = Math.max(0, toInt(p1.totalFiltered ?? 0));
  const pagesTotal = Math.max(1, Math.ceil(total / perPage));
  const want = Math.min(pagesTotal, pages);
  const data = { 1: p1 };
  let failed = [];
  if (want > 1) {
    const [more, f] = await x.fetchPages(p => historyUrl(cfg, type, p, hq, range_, lang), range(2, want));
    for (const k of Object.keys(more)) if (!(k in data)) data[k] = more[k];
    failed = f;
  }
  const order = pagesSorted(data);
  const zhById = new Map(); const learn = [];
  if (lang === 'ko' && !/\p{Script=Hangul}/u.test(hq)) {
    const [zhPages] = await x.fetchPages(p => historyUrl(cfg, type, p, hq, range_, 'zh'), order);
    for (const pn of pagesSorted(zhPages)) for (const l of vals(zhPages[pn].logs ?? [])) {
      let r; if (isArr(l) && (r = parseLog(l)) && r.id !== null) zhById.set(r.id, r.n);
    }
  }
  const logs = [], seen = new Set();
  for (const pn of order) {
    for (const l of vals(data[pn].logs ?? [])) {
      let row;
      if (!isArr(l) || !(row = parseLog(l))) continue;
      if (lang === 'ko') {
        const kn = row.n;
        const zn = elvis(row.id !== null ? (zhById.get(row.id) ?? '') : '', dictZh(dict, null, kn));
        if (zn !== '') { learn.push([null, zn, kn]); row.n = zn; }
        row.kn = kn;
      }
      const key = row.id !== null ? 'i:' + row.id : `t:${row.t}|${row.p}|${row.c}|${row.n}|${row.q}`;
      if (seen.has(key)) continue;
      seen.add(key);
      logs.push(row);
    }
  }
  if (learn.length) await x.learn(learn);
  return {
    ok: true, q, type, lang, fetchedAt: now(), tookMs: Date.now() - t0,
    range: toStr(p1.range ?? range_), requestedRange: range_, total,
    pages: { fetched: order.length, total: pagesTotal, failed: [...failed] },
    truncated: pagesTotal > want, logs,
  };
}

export function withAge(d) {
  d.age = Math.max(0, now() - toInt(d.fetchedAt));
  d.cached = d.cached ?? false;
  d.stale = d.stale ?? false;
  return d;
}
export { normName, stripBr };
