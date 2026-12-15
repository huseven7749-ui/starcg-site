<?php
// 一次性：寄「Email 通知即將停止」給有填 Email 的價格提醒會員。用 SiteGround 網站原本的寄信函式和寄件人（noreply@starcg.online），一人一封。
// 放在 public_html 外面（例如 /home/customer/www/starcg.online/notice/），所以網址打不開、也不動正式站的檔案。
//   php email-stop-notice.php          只數人數，不寄
//   php email-stop-notice.php send     寄出；只會寄一次（寄過會留 done.flag，重跑直接結束）
// 只輸出數量，不輸出地址。結果也寫在同資料夾的 result.txt。
declare(strict_types=1);
if (PHP_SAPI !== 'cli') { http_response_code(403); exit; }
$root = getenv('SC_ROOT') ?: __DIR__ . '/../public_html';   // SC_ROOT 只給本機測試用
require $root . '/api/_alerts.php';
$CUTOVER = '2026/12/22';   // 切換日不同時只改這裡
$subject = '【StarCG 價格提醒】Email 通知即將停止，請改用 Discord';
$body = <<<TXT
您好，感謝使用 starcg.online 的價格提醒。

網站近期更換主機，{$CUTOVER} 起價格提醒不再寄 Email，只保留 Discord 通知。

- 已經設定 Discord 的會員：不用做任何事，通知照常收到。
- 只填了 Email 的會員：請到 starcg.online 的價格提醒設定頁加上 Discord Webhook，就能繼續收到通知。

感謝您的支持！
StarCG 團隊
TXT;
$body = str_replace("\r\n", "\n", $body);

$to = []; $only = 0; $revoked = 0;
foreach (alerts_read() as $m) {
    $e = trim((string)($m['email'] ?? ''));
    if ($e === '') continue;
    if (!empty($m['revoked'])) { $revoked++; continue; }   // 已停用的開通碼不寄
    if (!isset($to[strtolower($e)]) && empty($m['discord'])) $only++;
    $to[strtolower($e)] = $e;
}
$say = function (string $s): void { $s = '[' . date('Y-m-d H:i:s') . "] $s\n"; echo $s; file_put_contents(__DIR__ . '/result.txt', $s, FILE_APPEND); };
$count = sprintf('要寄 %d 位，其中只填 Email 的 %d 位；已停用不寄 %d 位', count($to), $only, $revoked);
if (($argv[1] ?? '') !== 'send') { $say('試算：' . $count); exit; }
if (!$to) { $say('沒有收件人，沒有寄：' . $count); exit(1); }
$flag = @fopen(__DIR__ . '/done.flag', 'x');   // 先佔旗標再寄：就算排程重複執行也不會寄第二次
if (!$flag) exit;
$ok = 0; $bad = 0;
foreach ($to as $e) { alerts_send_mail($e, $subject, $body) ? $ok++ : $bad++; sleep(1); }
$say("已寄：$count → 成功 $ok 封，失敗 $bad 封");
