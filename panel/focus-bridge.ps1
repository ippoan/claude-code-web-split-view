# 起動パネル (アプリ版 artifact) と Chrome 拡張をつなぐ、127.0.0.1 だけの小さな WebSocket の受け口。
# パネルが childProcess で立てる (パネルを閉じれば一緒に終わる)。この拡張 (Origin で確認) の接続だけ受ける。
#   拡張 → ここ → パネル: WebSocket で届いた text を 1 行ずつ stdout へ (例 {"type":"tabs","sessions":[...]})
#   パネル → ここ → 拡張: stdin の 1 行を text frame で送る          (例 {"type":"focus","id":"session_..."})
# パネルには stdout で {"type":"bridge","state":"listening|connected|disconnected|error",...} も知らせる。
# 正本はこのファイル。起動パネルには同じ中身を埋め込んでいる (変えたら両方)。
param([int]$Port = 47831, [string]$Origin = 'chrome-extension://ibdmdncjfdpdmcakmdbdohieahjlkhoa')
$ErrorActionPreference = 'Stop'
$out = [Console]::Out
function Say($obj) { $out.WriteLine(($obj | ConvertTo-Json -Compress)); $out.Flush() }

try {
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
  $listener.Start()
} catch { Say @{ type = 'bridge'; state = 'error'; error = "$($_.Exception.Message)" }; exit 2 }
Say @{ type = 'bridge'; state = 'listening'; port = $Port }

$stdin = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false))
$lineTask = $stdin.ReadLineAsync()
$acceptTask = $listener.AcceptTcpClientAsync()
$client = $null; $ns = $null; $readTask = $null
$buf = New-Object byte[] 65536
$pending = [Collections.Generic.List[byte]]::new()

function Close-Client {
  if ($script:client) { try { $script:client.Close() } catch {}; Say @{ type = 'bridge'; state = 'disconnected' } }
  $script:client = $null; $script:ns = $null; $script:readTask = $null; $script:pending.Clear()
}
function Send-Frame([int]$opcode, [byte[]]$payload) {
  if (-not $script:ns) { return }
  $n = $payload.Length
  if ($n -lt 126) { $head = [byte[]]@((0x80 -bor $opcode), $n) }
  elseif ($n -lt 65536) { $head = [byte[]]@((0x80 -bor $opcode), 126, (($n -shr 8) -band 255), ($n -band 255)) }
  else { return }
  try { $script:ns.Write($head, 0, $head.Length); if ($n) { $script:ns.Write($payload, 0, $n) }; $script:ns.Flush() } catch { Close-Client }
}
# HTTP の upgrade を読んで 101 を返す。Origin が違えば断る (ブラウザのページは Origin を偽れない)
function Open-Client($c) {
  $c.ReceiveTimeout = 3000
  $s = $c.GetStream()
  $req = [Text.StringBuilder]::new(); $one = New-Object byte[] 1
  while ($req.Length -lt 8192 -and -not $req.ToString().EndsWith("`r`n`r`n")) {
    if ($s.Read($one, 0, 1) -le 0) { break }
    [void]$req.Append([char]$one[0])
  }
  $h = @{}
  foreach ($l in ($req.ToString() -split "`r`n")) { $i = $l.IndexOf(':'); if ($i -gt 0) { $h[$l.Substring(0, $i).Trim().ToLower()] = $l.Substring($i + 1).Trim() } }
  if ($h['origin'] -ne $Origin -or -not $h['sec-websocket-key']) {
    $no = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 403 Forbidden`r`nContent-Length: 0`r`nConnection: close`r`n`r`n")
    try { $s.Write($no, 0, $no.Length) } catch {}
    $c.Close(); return $false
  }
  $sha = [Security.Cryptography.SHA1]::Create()
  $accept = [Convert]::ToBase64String($sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($h['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')))
  $ok = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 101 Switching Protocols`r`nUpgrade: websocket`r`nConnection: Upgrade`r`nSec-WebSocket-Accept: $accept`r`n`r`n")
  $s.Write($ok, 0, $ok.Length)
  $c.ReceiveTimeout = 0
  Close-Client   # 新しい接続が来たら古い方は捨てる (拡張の service worker が作り直した)
  $script:client = $c; $script:ns = $s; $script:readTask = $s.ReadAsync($buf, 0, $buf.Length)
  Say @{ type = 'bridge'; state = 'connected' }
  return $true
}
# 溜まった bytes から完全な frame を取り出す (client の frame は mask 付き)
function Drain-Frames {
  while ($true) {
    $p = $script:pending
    if ($p.Count -lt 2) { return }
    $op = $p[0] -band 0x0F; $len = [int]($p[1] -band 0x7F); $at = 2
    if ($len -eq 126) { if ($p.Count -lt 4) { return }; $len = ([int]$p[2] -shl 8) -bor [int]$p[3]; $at = 4 }
    elseif ($len -eq 127) { Close-Client; return }
    $masked = ($p[1] -band 0x80) -ne 0
    $need = $at + $(if ($masked) { 4 } else { 0 }) + $len
    if ($p.Count -lt $need) { return }
    $data = New-Object byte[] $len
    if ($masked) { $mk = $p.GetRange($at, 4).ToArray(); $at += 4; for ($j = 0; $j -lt $len; $j++) { $data[$j] = $p[$at + $j] -bxor $mk[$j % 4] } }
    else { $p.CopyTo($at, $data, 0, $len) }
    $p.RemoveRange(0, $need)
    switch ($op) {
      1 { $out.WriteLine([Text.Encoding]::UTF8.GetString($data)); $out.Flush() }
      8 { Send-Frame 8 ([byte[]]@()); Close-Client; return }
      9 { Send-Frame 10 $data }
    }
  }
}

while ($true) {
  $tasks = [Collections.Generic.List[Threading.Tasks.Task]]::new()
  $tasks.Add($lineTask); $tasks.Add($acceptTask)
  if ($readTask) { $tasks.Add($readTask) }
  $i = [Threading.Tasks.Task]::WaitAny($tasks.ToArray(), 30000)
  if ($i -lt 0) { continue }
  $t = $tasks[$i]
  if ([object]::ReferenceEquals($t, $lineTask)) {
    if ($lineTask.IsFaulted -or $null -eq $lineTask.Result) { break }   # パネルが閉じた (stdin の終わり)
    Send-Frame 1 ([Text.Encoding]::UTF8.GetBytes($lineTask.Result))
    $lineTask = $stdin.ReadLineAsync()
  } elseif ([object]::ReferenceEquals($t, $acceptTask)) {
    if (-not $acceptTask.IsFaulted) { try { [void](Open-Client $acceptTask.Result) } catch {} }
    $acceptTask = $listener.AcceptTcpClientAsync()
  } else {
    $n = if ($readTask.IsFaulted) { 0 } else { $readTask.Result }
    if ($n -le 0) { Close-Client; continue }
    for ($j = 0; $j -lt $n; $j++) { $pending.Add($buf[$j]) }
    $readTask = $ns.ReadAsync($buf, 0, $buf.Length)
    Drain-Frames
  }
}
Close-Client
$listener.Stop()
