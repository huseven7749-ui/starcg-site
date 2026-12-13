// 錄一小批真的官方回應當測試資料（一次一頁、間隔 1.2 秒，不給官方壓力）
import { writeFileSync } from 'node:fs';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36 StarCGTools/1.0 (+https://starcg.online)';
const H = { 'User-Agent': UA, Referer: 'https://member.starcg.net/market.php', Accept: 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' };
const jobs = [];
for (const lang of ['zh', 'ko']) for (const page of [1, 2]) {
  jobs.push(['market.php', { type: 'all', search: '水晶', page, lang }]);
  jobs.push(['market.php', { type: 'pet', search: '', page, lang }]);
  jobs.push(['marketrecord.php', { type: 'all', search: '水晶', page, lang, range: '30d' }]);
}
jobs.push(['marketrecord.php', { type: 'all', search: '', page: 1, lang: 'zh', range: '30d' }]);
jobs.push(['marketrecord.php', { type: 'all', search: '', page: 1, lang: 'ko', range: '30d' }]);
for (const [path, p] of jobs) {
  const qs = new URLSearchParams({ ajax: 1, type: p.type, ...(path === 'market.php' ? { server: 'all', exact: 0 } : {}), page: p.page, search: p.search, ...(p.range ? { range: p.range } : {}), ...(p.lang === 'ko' ? { lang: 'ko' } : {}) });
  let r, txt;
  for (let t = 0; t < 3; t++) {
    r = await fetch(`https://member.starcg.net/${path}?${qs}`, { headers: H });
    txt = await r.text();
    if (r.status === 200) break;
    await new Promise(s => setTimeout(s, 2500));
  }
  const key = [path, p.type, p.search, p.page, p.lang, p.range || ''].join('|');
  const file = 'fixtures/' + Buffer.from(key).toString('base64url') + '.json';
  writeFileSync(file, txt);
  console.log(r.status, txt.length, key);
  await new Promise(s => setTimeout(s, 1200));
}
