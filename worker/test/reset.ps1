# Reset both sides before a comparison run: stop PHP site (8090), fixture upstream (8092), wrangler dev (8787); clear caches.
# (ASCII only: Windows PowerShell 5.1 reads BOM-less files as ANSI)
$pat = 'fixture-server\.mjs|-S 127\.0\.0\.1:8090|wrangler.*dev --port 8787'
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $pat } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
foreach ($port in 8090,8092,8787) { Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue } }
Start-Sleep 2
$left = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in 8090,8092,8787 })
if ($left.Count) { 'ports still in use: ' + (($left | ForEach-Object { '{0}/{1}' -f $_.LocalPort, $_.OwningProcess }) -join ' '); exit 1 }
Remove-Item -Recurse -Force (Join-Path $PSScriptRoot '..\.wrangler\state') -ErrorAction SilentlyContinue
Get-ChildItem (Join-Path $PSScriptRoot '..\..\dist\cache') -Force | Where-Object Name -ne '.htaccess' | Remove-Item -Recurse -Force
'reset ok'
