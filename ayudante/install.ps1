# Instala el ayudante de Falcon Video Downloader para el usuario actual (sin permisos de administrador).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is much faster without the progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$ExtensionId = 'ekahgcekhlcfkjemnflcnamglglanpih'
$HostName = 'com.falcon.videodl'
$Dest = Join-Path $env:LOCALAPPDATA 'FalconDL'
$Src = $PSScriptRoot

function Step($t) { Write-Host ''; Write-Host "==> $t" -ForegroundColor Cyan }

Step "Copiando el ayudante en $Dest"
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
Copy-Item -Force (Join-Path $Src 'host.ps1'), (Join-Path $Src 'host.bat') $Dest

Step 'Descargando yt-dlp (el motor que entiende miles de sitios)'
Invoke-WebRequest -UseBasicParsing 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' -OutFile (Join-Path $Dest 'yt-dlp.exe')

if (-not (Test-Path (Join-Path $Dest 'ffmpeg.exe'))) {
  Step 'Descargando ffmpeg (une audio y video). Son unos 150 MB, puede tardar unos minutos...'
  $zip = Join-Path $env:TEMP 'falcondl-ffmpeg.zip'
  $tmp = Join-Path $env:TEMP 'falcondl-ffmpeg'
  Invoke-WebRequest -UseBasicParsing 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip' -OutFile $zip
  if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
  Expand-Archive -Path $zip -DestinationPath $tmp
  Get-ChildItem -Path $tmp -Recurse -Include 'ffmpeg.exe', 'ffprobe.exe' | Copy-Item -Destination $Dest -Force
  Remove-Item -Recurse -Force $tmp, $zip
} else {
  Step 'ffmpeg ya estaba instalado'
}

if (-not (Test-Path (Join-Path $Dest 'deno.exe'))) {
  Step 'Descargando Deno (YouTube lo necesita para resolver sus protecciones)'
  $zip = Join-Path $env:TEMP 'falcondl-deno.zip'
  Invoke-WebRequest -UseBasicParsing 'https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip' -OutFile $zip
  Expand-Archive -Force -Path $zip -DestinationPath $Dest
  Remove-Item -Force $zip
}

Step 'Registrando el ayudante en Chrome y Edge'
$manifestPath = Join-Path $Dest "$HostName.json"
$manifest = [ordered]@{
  name = $HostName
  description = 'Falcon Video Downloader helper'
  path = (Join-Path $Dest 'host.bat')
  type = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
foreach ($browser in 'Google\Chrome', 'Microsoft\Edge', 'BraveSoftware\Brave-Browser') {
  $key = "HKCU:\Software\$browser\NativeMessagingHosts\$HostName"
  New-Item -Force -Path $key | Out-Null
  Set-Item -Path $key -Value $manifestPath
}

Step 'Comprobando'
$v = & (Join-Path $Dest 'yt-dlp.exe') --version
Write-Host "yt-dlp $v"
Write-Host ''
Write-Host 'Listo. Vuelve a Chrome y abre la ventana de la extension: debe decir "Ayudante conectado".' -ForegroundColor Green
