# Falcon Video Downloader - ayudante (native messaging host)
# Chrome starts this script for each request and talks to it through stdin/stdout:
# every message is a 4-byte little-endian length followed by UTF-8 JSON.
# Compatible with Windows PowerShell 5.1 (no PowerShell 7 syntax).

$ErrorActionPreference = 'Stop'
$HelperVersion = '0.7.0'

$Here = $PSScriptRoot
$IsWin = [System.Environment]::OSVersion.Platform -eq 'Win32NT'
$YtDlp = $env:FALCONDL_YTDLP
if (-not $YtDlp) { $YtDlp = Join-Path $Here $(if ($IsWin) { 'yt-dlp.exe' } else { 'yt-dlp' }) }
$FfmpegDir = $env:FALCONDL_FFMPEG_DIR
if (-not $FfmpegDir) { $FfmpegDir = $Here }

$StdIn = [Console]::OpenStandardInput()
$StdOut = [Console]::OpenStandardOutput()
$Utf8 = New-Object System.Text.UTF8Encoding($false)

function Send-Message($obj) {
  $json = ConvertTo-Json -InputObject $obj -Depth 8 -Compress
  $bytes = $Utf8.GetBytes($json)
  $len = [BitConverter]::GetBytes([int32]$bytes.Length)
  $StdOut.Write($len, 0, 4)
  $StdOut.Write($bytes, 0, $bytes.Length)
  $StdOut.Flush()
}

function Read-Exact([int]$count) {
  $buf = New-Object byte[] $count
  $got = 0
  while ($got -lt $count) {
    $n = $StdIn.Read($buf, $got, $count - $got)
    if ($n -le 0) { return $null }
    $got += $n
  }
  return ,$buf
}

function Read-Message {
  $head = Read-Exact 4
  if ($null -eq $head) { return $null }
  $len = [BitConverter]::ToInt32($head, 0)
  $body = Read-Exact $len
  if ($null -eq $body) { return $null }
  return ($Utf8.GetString($body) | ConvertFrom-Json)
}

function Get-DownloadsDir {
  if ($env:FALCONDL_OUT) { return $env:FALCONDL_OUT }
  if ($IsWin) {
    # The real Downloads folder (it can be moved to another drive).
    try {
      $p = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' -ErrorAction Stop).'{374DE290-123F-4565-9164-39C4925E467B}'
      if ($p) { return [Environment]::ExpandEnvironmentVariables($p) }
    } catch {}
  }
  return (Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Downloads')
}

# Folder for a request: Downloads, or the subfolder the extension asks for ("Falcon/youtube.com").
# Each part is cleaned, so the result can never leave Downloads.
function Get-TargetDir($req) {
  $dir = Get-DownloadsDir
  foreach ($part in ([string]$req.folder -split '[\\/]')) {
    $name = ($part -replace '[:*?"<>|%\x00-\x1f]', ' ').Trim().TrimEnd('.', ' ')
    if ($name) { $dir = Join-Path $dir $name }
  }
  return $dir
}

# Windows command-line quoting: double the backslashes that precede a quote, escape the quote.
function Quote-Arg([string]$s) {
  $s = [regex]::Replace($s, '(\\*)"', { param($m) ($m.Groups[1].Value * 2) + '\"' })
  $s = [regex]::Replace($s, '(\\+)$', { param($m) $m.Groups[1].Value * 2 })
  return '"' + $s + '"'
}

function New-YtDlpProcess([string[]]$ytArgs) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $YtDlp
  $psi.Arguments = ($ytArgs | ForEach-Object { Quote-Arg $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = $Utf8
  $psi.StandardErrorEncoding = $Utf8
  $psi.EnvironmentVariables['PYTHONIOENCODING'] = 'utf-8'
  $psi.EnvironmentVariables['PYTHONUTF8'] = '1'
  return [System.Diagnostics.Process]::Start($psi)
}

function Stop-Tree($proc) {
  if ($proc.HasExited) { return }
  if ($IsWin) { & taskkill.exe /PID $proc.Id /T /F 2>$null | Out-Null } else { try { $proc.Kill($true) } catch { $proc.Kill() } }
}

function Common-Args($req) {
  $a = @('--no-playlist', '--encoding', 'utf-8', '--ffmpeg-location', $FfmpegDir)
  # YouTube needs a JavaScript runtime; the installer puts Deno next to yt-dlp.
  $deno = Join-Path $Here 'deno.exe'
  if (Test-Path $deno) { $a += @('--js-runtimes', ('deno:' + $deno)) }
  if ($req.headers) {
    foreach ($p in $req.headers.PSObject.Properties) { $a += @('--add-header', ($p.Name + ':' + $p.Value)) }
  }
  return $a
}

# --- info: title, duration and qualities of a page or media URL ---
function Invoke-Info($req) {
  $a = (Common-Args $req) + @('-J', '--', $req.url)
  $proc = New-YtDlpProcess $a
  $errTask = $proc.StandardError.ReadToEndAsync()
  $out = $proc.StandardOutput.ReadToEnd()
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0 -or -not $out) {
    $err = ($errTask.Result -split "`n" | Where-Object { $_ -match 'ERROR' } | Select-Object -Last 1)
    if (-not $err) { $err = 'yt-dlp no pudo leer esta página.' }
    Send-Message @{ type = 'error'; error = ($err -replace '^ERROR:\s*', '').Trim() }
    return
  }
  $info = $out | ConvertFrom-Json
  $heights = @()
  $hasAudio = $false
  foreach ($f in @($info.formats)) {
    if ($f.vcodec -and $f.vcodec -ne 'none' -and $f.height) { $heights += [int]$f.height }
    if ($f.acodec -and $f.acodec -ne 'none') { $hasAudio = $true }
  }
  if (-not $info.formats -and $info.height) { $heights += [int]$info.height }
  $heights = @($heights | Sort-Object -Descending -Unique)
  Send-Message @{
    type = 'info'; title = $info.title; duration = $info.duration; thumbnail = $info.thumbnail
    extractor = $info.extractor_key; isLive = [bool]$info.is_live; heights = $heights; hasAudio = $hasAudio
  }
}

# --- download: runs yt-dlp, reports progress, stops it if Chrome disconnects ---
function Invoke-Download($req) {
  $outDir = Get-TargetDir $req
  $tmpl = '%(title).150B [%(id)s].%(ext)s'
  if ($req.filename) { $tmpl = ($req.filename -replace '[\\/:*?"<>|%]', ' ') + '.%(ext)s' }
  # A live recording is cut when the user stops it, so keep it as MPEG-TS, which plays even when cut.
  if ($req.live) { $tmpl = $tmpl -replace '\.%\(ext\)s$', '.ts' }
  $a = (Common-Args $req) + @('--newline', '--progress', '--no-simulate', '--no-mtime', '--windows-filenames',
    '-P', $outDir, '-o', $tmpl,
    '--progress-template', 'download:FDLP %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s',
    '--print', 'after_move:FDLF %(filepath)s')

  $h = 0
  if ($req.height) { $h = [int]$req.height }
  if ($req.mode -eq 'audio') {
    $a += @('-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0')
  } elseif ($h -gt 0) {
    $a += @('-f', "bv*[height<=$h]+ba/b[height<=$h]/bv*+ba/b", '--merge-output-format', 'mp4', '-S', 'vcodec:h264,res,acodec:m4a')
  } else {
    $a += @('-f', 'bv*+ba/b', '--merge-output-format', 'mp4', '-S', 'vcodec:h264,res,acodec:m4a')
  }
  if ($req.live) { $a += @('--hls-use-mpegts', '--no-part') }
  $a += @('--', $req.url)

  $started = (Get-Date).AddSeconds(-2)
  $proc = New-YtDlpProcess $a
  $errTask = $proc.StandardError.ReadToEndAsync()
  $lineTask = $proc.StandardOutput.ReadLineAsync()
  $head = New-Object byte[] 4
  $stdinTask = $StdIn.ReadAsync($head, 0, 4)   # completes when Chrome closes the port
  $file = $null
  $lastSent = [DateTime]::MinValue

  while ($true) {
    if ($stdinTask.IsCompleted) {
      # Chrome closed the port: the user cancelled. Stop yt-dlp and remove its partial files.
      Stop-Tree $proc
      if ($req.filename -and -not $req.live) {
        Start-Sleep -Milliseconds 500
        $base = ($req.filename -replace '[\\/:*?"<>|%]', ' ')
        Get-ChildItem -LiteralPath $outDir -File -ErrorAction SilentlyContinue |
          Where-Object { $_.Name.StartsWith($base) -and $_.LastWriteTime -ge $started -and $_.Name -match '\.(part|ytdl|temp)$|\.part-Frag|\.f\d+\.' } |
          Remove-Item -Force -ErrorAction SilentlyContinue
      }
      return
    }
    if (-not $lineTask.Wait(250)) { continue }
    $line = $lineTask.Result
    if ($null -eq $line) { break }
    $lineTask = $proc.StandardOutput.ReadLineAsync()

    if ($line.StartsWith('FDLP ')) {
      if (([DateTime]::Now - $lastSent).TotalMilliseconds -lt 400) { continue }
      $lastSent = [DateTime]::Now
      $parts = $line.Substring(5).Split('|')
      $pct = ($parts[0] -replace '[^0-9.]', '')
      $msg = @{ type = 'progress'; speed = $parts[1].Trim(); eta = $parts[2].Trim() }
      if ($pct) { $msg.percent = [double]::Parse($pct, [Globalization.CultureInfo]::InvariantCulture) }
      if ($parts[3] -match '^\d+') { $msg.bytes = [int64]$Matches[0] }
      Send-Message $msg
    } elseif ($line.StartsWith('FDLF ')) {
      $file = $line.Substring(5).Trim()
    } elseif ($line -match '^\[(Merger|ExtractAudio|FixupM3u8|VideoConvertor)\]') {
      Send-Message @{ type = 'progress'; stage = 'merging' }
    }
  }
  $proc.WaitForExit()
  if ($proc.ExitCode -eq 0 -and $file) {
    $size = $null
    try { $size = (Get-Item -LiteralPath $file).Length } catch {}
    Send-Message @{ type = 'done'; file = $file; size = $size }
  } else {
    $err = ($errTask.Result -split "`n" | Where-Object { $_ -match 'ERROR' } | Select-Object -Last 1)
    if (-not $err) { $err = "yt-dlp terminó con código $($proc.ExitCode)." }
    Send-Message @{ type = 'error'; error = ($err -replace '^ERROR:\s*', '').Trim() }
  }
}

function Invoke-Ping {
  $v = $null
  try { $v = (& $YtDlp --version 2>$null | Select-Object -First 1) } catch {}
  $ff = Test-Path (Join-Path $FfmpegDir $(if ($IsWin) { 'ffmpeg.exe' } else { 'ffmpeg' }))
  if (-not $ff -and -not $IsWin) { $ff = [bool](Get-Command ffmpeg -ErrorAction SilentlyContinue) }
  $deno = Test-Path (Join-Path $Here 'deno.exe')
  Send-Message @{ type = 'pong'; version = $HelperVersion; ytdlp = $v; ffmpeg = $ff; deno = $deno; downloads = (Get-DownloadsDir); folders = $true }
}

function Invoke-Update {
  $proc = New-YtDlpProcess @('-U')
  $out = $proc.StandardOutput.ReadToEnd()
  $proc.WaitForExit()
  Send-Message @{ type = 'updated'; output = $out.Trim() }
}

function Invoke-Open($req) {
  # "found" tells the extension whether the file is still where it was saved.
  $found = [bool]($req.file -and (Test-Path -LiteralPath $req.file))
  if ($IsWin) {
    $dir = Get-TargetDir $req
    if (-not (Test-Path -LiteralPath $dir)) { $dir = Get-DownloadsDir }
    if ($found) { Start-Process explorer.exe -ArgumentList ('/select,"' + $req.file + '"') }
    else { Start-Process explorer.exe -ArgumentList ('"' + $dir + '"') }
  }
  Send-Message @{ type = 'ok'; found = $found }
}

try {
  $req = Read-Message
  if ($null -eq $req) { exit 0 }
  switch ($req.type) {
    'ping' { Invoke-Ping }
    'info' { Invoke-Info $req }
    'download' { Invoke-Download $req }
    'update' { Invoke-Update }
    'open' { Invoke-Open $req }
    default { Send-Message @{ type = 'error'; error = "Petición desconocida: $($req.type)" } }
  }
} catch {
  try { Send-Message @{ type = 'error'; error = $_.Exception.Message } } catch {}
}
