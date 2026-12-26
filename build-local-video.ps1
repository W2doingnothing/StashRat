param([string]$PythonExe = '.\.local-runtime\Scripts\python.exe', [switch]$ReleaseOnly)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$appName = 'StashRat'
$iconPath = Join-Path $PSScriptRoot 'app.ico'
$webAssets = Join-Path $PSScriptRoot 'local_video/web'
Push-Location (Join-Path $PSScriptRoot 'frontend')
try {
    & npm ci
    if ($LASTEXITCODE -ne 0) { throw 'Frontend locked install failed' }
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed' }
} finally { Pop-Location }
& $PythonExe -m PyInstaller --noconfirm --onedir --contents-directory 'local-video-runtime' --windowed --name $appName --distpath '.dist-local' --workpath '.build-local/work' --specpath '.build-local' --collect-all gallery_dl --collect-all webview --collect-all pythonnet --collect-all clr_loader --collect-all cryptg --hidden-import _cffi_backend --hidden-import socks --add-data "$webAssets;local_video/web" --icon $iconPath 'launch_local_video.py'
if ($LASTEXITCODE -ne 0) { throw 'PyInstaller build failed' }
$builtDir = Join-Path $PSScriptRoot ".dist-local/$appName"
& $PythonExe 'scripts/prepare-release.py' --record-build $builtDir
if ($LASTEXITCODE -ne 0) { throw 'Release provenance check failed; commit source and install locked build dependencies' }
if ($ReleaseOnly) { return }
$runtimeDir = Join-Path $PSScriptRoot 'local-video-runtime'
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $builtDir "$appName.exe") -Destination $PSScriptRoot -Force
Get-ChildItem -LiteralPath (Join-Path $builtDir 'local-video-runtime') | Copy-Item -Destination $runtimeDir -Recurse -Force
