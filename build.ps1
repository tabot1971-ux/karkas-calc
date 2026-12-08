$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$appDir = Join-Path $root 'app'
$srcDir = Join-Path $root 'src'
$build = Join-Path $env:TEMP 'opencode\calcbuild'
$resDir = Join-Path $build 'res'
$srcBuild = Join-Path $build 'src'

if (Test-Path $build) { Remove-Item -Recurse -Force $build }
New-Item -ItemType Directory -Force -Path $resDir | Out-Null
New-Item -ItemType Directory -Force -Path $srcBuild | Out-Null

$resourceFiles = @('index.html','styles.css','app.js','data.js','xlsx.js','app.ico','KarkasCalc.exe')
foreach ($f in @('index.html','styles.css','app.js','data.js','xlsx.js','app.ico')) {
    Copy-Item (Join-Path $appDir $f) (Join-Path $resDir $f) -Force
}

# csc reads UTF-8 reliably when a BOM is present.
$utf8Bom = New-Object System.Text.UTF8Encoding($true)
foreach ($f in @('Launcher.cs','Setup.cs')) {
    $text = [System.IO.File]::ReadAllText((Join-Path $srcDir $f), [System.Text.Encoding]::UTF8)
    [System.IO.File]::WriteAllText((Join-Path $srcBuild $f), $text, $utf8Bom)
}

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
$common = @('/nologo','/target:winexe','/r:System.dll','/r:System.Core.dll','/r:System.Windows.Forms.dll','/r:System.Drawing.dll')

& $csc @common ("/win32icon:" + (Join-Path $resDir 'app.ico')) ("/out:" + (Join-Path $build 'KarkasCalc.exe')) (Join-Path $srcBuild 'Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed.' }
Copy-Item (Join-Path $build 'KarkasCalc.exe') (Join-Path $appDir 'KarkasCalc.exe') -Force
Copy-Item (Join-Path $build 'KarkasCalc.exe') (Join-Path $resDir 'KarkasCalc.exe') -Force

$lines = @()
foreach ($f in $resourceFiles) {
    $lines += ('/resource:' + (Join-Path $resDir $f) + ',app.' + $f)
}
$rsp = Join-Path $build 'setup.rsp'
[System.IO.File]::WriteAllLines($rsp, $lines, [System.Text.Encoding]::ASCII)

& $csc @common ("/win32icon:" + (Join-Path $resDir 'app.ico')) ("/out:" + (Join-Path $build 'setup.exe')) ('@' + $rsp) (Join-Path $srcBuild 'Setup.cs')
if ($LASTEXITCODE -ne 0) { throw 'Setup compilation failed.' }
Copy-Item (Join-Path $build 'setup.exe') (Join-Path $root 'setup.exe') -Force

Write-Output ('Built: ' + (Join-Path $root 'setup.exe'))
