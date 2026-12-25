# Quita el ayudante de Falcon Video Downloader.
$HostName = 'com.falcon.videodl'
foreach ($browser in 'Google\Chrome', 'Microsoft\Edge', 'BraveSoftware\Brave-Browser') {
  Remove-Item -Force -ErrorAction SilentlyContinue -Path "HKCU:\Software\$browser\NativeMessagingHosts\$HostName"
}
Remove-Item -Recurse -Force -ErrorAction SilentlyContinue (Join-Path $env:LOCALAPPDATA 'FalconDL')
Write-Host 'Ayudante desinstalado.' -ForegroundColor Green
