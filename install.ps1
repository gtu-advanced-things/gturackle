$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

if ([Environment]::OSVersion.Platform -ne 'Win32NT') {
    throw 'This installer requires Windows.'
}
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Open PowerShell as Administrator to install gturackle for all users.'
}
$architecture = $env:PROCESSOR_ARCHITEW6432
if (!$architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }
switch ($architecture) {
    AMD64 {
        $target = 'x64'
        $digest = 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
    }
    ARM64 {
        $target = 'arm64'
        $digest = 'b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14'
    }
    default { throw 'gturackle supports Windows x64 and ARM64.' }
}

$root = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'gturackle'
$bin = Join-Path $root 'bin'
$apps = Join-Path $root 'apps'
$runtime = Join-Path $root 'runtime'
New-Item -ItemType Directory -Force -Path $bin, $apps, $runtime | Out-Null
$release = 'v24.22.3'
$name = "node-$release-win-$target"
$node = Join-Path $runtime "$name.exe"
$id = [Guid]::NewGuid().ToString('N')
$stage = Join-Path $root ".install-$id"
$bundle = Join-Path $apps $id
$shim = Join-Path $bin 'gturackle.cmd'
$installed = $false
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    if (!(Test-Path -LiteralPath $node -PathType Leaf)) {
        $archive = Join-Path $stage 'node.zip'
        Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$release/$name.zip" -OutFile $archive
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $digest) {
            throw 'Node.js archive checksum failed.'
        }
        Expand-Archive -LiteralPath $archive -DestinationPath $stage
        Move-Item -LiteralPath (Join-Path $stage "$name\node.exe") -Destination $node
    }
    $archive = Join-Path $stage 'app.zip'
    Invoke-WebRequest -UseBasicParsing 'https://codeload.github.com/gtu-advanced-things/gturackle/zip/refs/heads/main' -OutFile $archive
    Expand-Archive -LiteralPath $archive -DestinationPath $stage
    $project = Join-Path $stage 'gturackle-main'
    if (!(Test-Path -LiteralPath (Join-Path $project 'src\cli.js') -PathType Leaf)) {
        throw 'The gturackle archive is missing the CLI.'
    }
    New-Item -ItemType Directory -Path $bundle | Out-Null
    foreach ($item in 'src', 'package.json', 'LICENSE') {
        Move-Item -LiteralPath (Join-Path $project $item) -Destination $bundle
    }
    & $node (Join-Path $bundle 'src\cli.js') --version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'The gturackle CLI could not start.' }

    $stagedShim = Join-Path $stage 'gturackle.cmd'
    $command = '@echo off' + "`r`n" + 'setlocal' + "`r`n" + 'set "GTURACKLE_LAUNCHER=%~f0"' + "`r`n" +
        ('"%~dp0..\runtime\{0}.exe" "%~dp0..\apps\{1}\src\cli.js" %*' -f $name, $id) + "`r`n"
    [IO.File]::WriteAllText($stagedShim, $command, [Text.Encoding]::ASCII)
    Move-Item -Force -LiteralPath $stagedShim -Destination $shim
    $installed = $true
    $machineEnvironment = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey(
        'SYSTEM\CurrentControlSet\Control\Session Manager\Environment', $true)
    try {
        $machinePath = $machineEnvironment.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
        if (($machinePath -split ';') -notcontains $bin) {
            $newPath = if ([string]::IsNullOrEmpty($machinePath)) { $bin } else { "$bin;$machinePath" }
            $valueKind = if ($machinePath) { $machineEnvironment.GetValueKind('Path') } else { 'ExpandString' }
            $machineEnvironment.SetValue('Path', $newPath, $valueKind)
        }
    } finally {
        $machineEnvironment.Close()
    }
    if (($env:Path -split ';') -notcontains $bin) { $env:Path = "$bin;$env:Path" }
    Write-Host "Installed gturackle at $shim"
} finally {
    Remove-Item -LiteralPath $stage -Recurse -Force
    if (!$installed -and (Test-Path -LiteralPath $bundle)) {
        Remove-Item -LiteralPath $bundle -Recurse -Force
    }
}
