// 排隊規則測試（時間加速 20 倍）：模擬官方額度桶，看會不會被擋、小查詢要等多久、排程有沒有讓路
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../src/upstream.js', import.meta.url), 'utf8').replace(/\r/g, '');
const pick = (a, b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a)));
const K = 20, sleep = ms => new Promise(r => setTimeout(r, ms));
const C = new Function('sleep', `return class { constructor(cfg){ this.cfg=cfg; this.tok=cfg.upstream_burst; this.tokAt=Date.now(); this.paceNext=0; this.userFly=0; }\n${pick('  tokens() {', '  /**\n   * 排隊等額度')}${pick('  async pace(', '  cooldown() {')} }`)(sleep);
const o = new C({ upstream_burst: 8, upstream_refill: 4.1 / K, upstream_gap: 0.6 / K });
const SHARE = process.argv.includes('--shared'); let nextOther = 0;   // --shared：同一個 IP 有別人每 8 秒用掉 1 次
let tok = 9, at = Date.now(), blocked = 0, sent = 0; const T0 = Date.now(), sec = t => ((t - T0) / 1000 * K).toFixed(1);
const official = () => { const t = Date.now(); tok = Math.min(9, tok + (t - at) / 1000 * K / 4); at = t; if (SHARE && (t - T0) / 1000 * K > nextOther) { nextOther += 8; if (tok >= 1) tok--; } sent++; if (tok < 1) { blocked++; return Math.ceil((1 - tok) * 4); } tok--; return 0; };
const one = async (keep, bg) => { for (;;) { if (!(await o.pace(1, 400 / K, keep, bg))) return false; const ra = official(); if (!ra) return true; await o.backoff(ra / K, true); } };
const query = async (name, pages, delay) => { await sleep(delay * 1000 / K); const t = Date.now(); o.userFly++; for (let p = 1; p <= pages; p++) await one(p > 1 ? 1 : 0, false); o.userFly--; const s = (Date.now() - t) / 1000 * K; console.log(`  ${name}（${pages} 頁）${s.toFixed(1)} 秒`); return s; };
const cron = (async () => { const c0 = Date.now(); for (let i = 0; i < 12; i++) await one(Math.max(0, 4 - Math.floor((Date.now() - c0) * K / 30000)), true); console.log('  排程 12 次在第', sec(Date.now()), '秒做完'); return true; })();
const small = [query('小查詢 A', 1, 8), query('小查詢 B', 1, 30), query('小查詢 C', 1, 38)], big = query('大查詢', 12, 28);
const s = await Promise.all(small); await big; const c = await cron;
let bad = 0; const ok = (n, v) => { if (!v) bad++; console.log((v ? '✓ ' : '✗ ') + n); };
ok(`被官方擋 ${blocked}／${sent} 次（應不到 ${SHARE ? 5 : 1} 成）`, blocked <= sent * (SHARE ? 0.5 : 0.1));
ok('小查詢最多等 9 秒', Math.max(...s) < 9); ok('排程有做完', c);
process.exit(bad ? 1 : 0);
