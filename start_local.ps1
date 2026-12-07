param(
  [int]$Port = 38472
)

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$publicDir = Join-Path $root "public"
$url = "http://127.0.0.1:$Port"

Write-Host "Starting local server at $url ..." -ForegroundColor Yellow
Start-Process $url
python -m http.server $Port --bind 127.0.0.1 -d "$publicDir"
