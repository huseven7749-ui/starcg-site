// 後端設定：數值照 static/api/config.php。本機測試可用環境變數覆寫（見 cfgFrom）。
export const CONFIG = {
  upstream_market: 'https://member.starcg.net/market.php',
  upstream_history: 'https://member.starcg.net/marketrecord.php',
  upstream_pets: 'https://guide.starcg.net/data/pets.json',
  upstream_pet_img: 'https://guide.starcg.net/pet/%s.gif',
  upstream_fx: 'https://open.er-api.com/v6/latest/TWD',
  referer: 'https://member.starcg.net/market.php',
  user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36 StarCGTools/1.0 (+https://starcg.online)',

  // Durable Object 免費版每天（00:00 UTC 重置）最多寫 10 萬列，用完整個 DO 停擺（12/13 試搬時發生過）。自己記帳，超過就先停次要的寫入：
  write_soft: 60000,    // 超過：不存查價快取、熱門搜尋、中韓對照、失敗紀錄，不跑學韓文（查價照樣能用，只是每次都向官方抓）
  write_hard: 75000,    // 超過：連成交紀錄、價格提醒排程都先停（明天 08:00 自動恢復）
  write_import: 40000,  // 搬資料：今天寫到這裡就停，剩下的明天再搬
  market_ttl: 120,
  history_ttl: 600,
  fresh_min_age: 20,
  stale_max_age: 21600,

  market_max_pages: 15,
  history_max_pages: 10,
  batch_max_names: 30,
  batch_max_pages: 5,
  pet_browse_ttl: 300,
  pet_browse_max_pages: 30,
  concurrency: 2,
  upstream_slots: 2,
  upstream_gap: 0.6,
  upstream_burst: 8,      // 官方額度桶：最多連續幾次
  upstream_refill: 4.1,   // 官方額度桶：幾秒補 1 次
  fetch_deadline: 40,
  item_img_per_min: 300,
  item_img_per_ip: 60,
  timeout: 12,
  rate_limit_per_min: 40,
  upstream_pages_per_min: 240,

  hot_half_life: 6 * 3600,
  hot_max_len: 20,

  // Cloudflare 免費方案：Durable Object 每次被呼叫最多 50 個子請求，留 2 個餘裕
  subrequest_budget: 48,
};

/** 環境變數 CFG_<鍵名>（例如 CFG_UPSTREAM_MARKET）覆寫設定，給本機接假官方 API 用 */
export function cfgFrom(env) {
  const c = { ...CONFIG };
  for (const k of Object.keys(CONFIG)) {
    const v = env?.['CFG_' + k.toUpperCase()];
    if (v === undefined || v === '') continue;
    c[k] = typeof CONFIG[k] === 'number' ? Number(v) : String(v);
  }
  c.no_limits = env?.SC_NO_LIMITS === '1';
  return c;
}
