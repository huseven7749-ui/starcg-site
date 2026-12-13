<?php
// 本機比對測試用：PHP 版的上游改成假上游（fixture-server 8092），限流放寬，站長金鑰用測試值（run-compare.sh／run-s4.sh 會複製到 dist/api/）
$SC_CONFIG['upstream_market'] = 'http://127.0.0.1:8092/market.php';
$SC_CONFIG['upstream_history'] = 'http://127.0.0.1:8092/marketrecord.php';
$SC_CONFIG['upstream_pet_img'] = 'http://127.0.0.1:8092/pet.php?id=%s';
$SC_CONFIG['upstream_pets'] = 'http://127.0.0.1:8092/pets.json';
$SC_CONFIG['rate_limit_per_min'] = 1000;
$SC_CONFIG['alerts_admin_key'] = 'localtestadminkey123';
