[CmdletBinding()]
param([switch]$Offline, [switch]$Stage)
$ErrorActionPreference = 'Stop'
$tag = '@RELEASE_TAG@'
if ($tag -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+$') { throw 'Use the installer from a Piko release.' }
$repository = '@RELEASE_REPOSITORY@'
if ($env:PIKO_RELEASE_REPOSITORY) { $repository = $env:PIKO_RELEASE_REPOSITORY }
$cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$arch = switch ($cpu) { 'AMD64' { 'x64' }; 'ARM64' { 'arm64' }; default { throw 'Unsupported Windows CPU.' } }
$asset = "piko-$tag-win32-$arch.tar.gz"
$base = Join-Path $env:LOCALAPPDATA 'PikoCLI'
$releases = Join-Path $base 'releases'
$null = New-Item -ItemType Directory -Force $releases
$lock = Join-Path $base 'install.lock'
$null = New-Item -ItemType Directory $lock -ErrorAction Stop
$stageDir = Join-Path $base ([guid]::NewGuid().ToString())
try {
    $null = New-Item -ItemType Directory $stageDir
    if ($Offline) { $dir = $PSScriptRoot }
    else {
        if ($repository -notmatch '^[\w.-]+/[\w.-]+$') { throw 'No release repository configured. Use -Offline with the release files.' }
        $useGh = $false
        if (Get-Command gh -CommandType Application -ErrorAction SilentlyContinue) {
            try {
                & gh auth status --hostname github.com *> $null
                $useGh = $LASTEXITCODE -eq 0
            } catch {
                $useGh = $false
            }
        }
        if ($useGh) {
            & gh release download $tag --repo $repository --pattern $asset --pattern "$asset.sha256" --dir $stageDir
            if ($LASTEXITCODE) { throw 'Release download failed. Check repository access and the release assets.' }
        } else {
            $url = "https://github.com/$repository/releases/download/$tag"
            foreach ($file in @($asset, "$asset.sha256")) {
                try {
                    Invoke-WebRequest -UseBasicParsing -Uri "$url/$file" -OutFile (Join-Path $stageDir $file)
                } catch {
                    throw "Could not download $file. For a private release, run gh auth login with an account that can read $repository."
                }
            }
        }
        $dir = $stageDir
    }
    $archive = Join-Path $dir $asset
    $hash = (Get-Content -LiteralPath "$archive.sha256" -TotalCount 1).Split(' ')[0]
    if ($hash -notmatch '^[0-9a-f]{64}$' -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $hash) { throw 'Archive checksum mismatch.' }
    $payload = Join-Path $stageDir 'payload'
    $null = New-Item -ItemType Directory $payload
    & tar.exe -xzf $archive -C $payload
    if ($LASTEXITCODE) { throw 'Archive extraction failed.' }
    $metadata = Get-Content -Raw (Join-Path $payload 'package.json') | ConvertFrom-Json
    if ($tag -ne "v$($metadata.version)") { throw 'Unexpected package version.' }
    foreach ($name in @('node.exe','piko.cmd','native-host.cmd','build\extension\manifest.json')) {
        if (!(Test-Path -LiteralPath (Join-Path $payload $name) -PathType Leaf)) { throw "Incomplete package: $name" }
    }
    $current = Join-Path $base 'current'
    if ((Test-Path $current) -and !$Stage) {
        $state = & "$current\node.exe" "$current\cli\piko.ts" status
        if ($LASTEXITCODE -or $state -ne 'Service stopped. Run: piko') { throw 'Finish live terminals and stop Piko before upgrading.' }
    }
    $target = Join-Path $releases "$tag-$arch"
    if (!(Test-Path $target)) { Move-Item -LiteralPath $payload -Destination $target }
    if (!$Stage) {
        $manifest = Join-Path $base 'local.piko.cli.json'
        $regPath = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\local.piko.cli'
        if (Test-Path $regPath) {
            $registered = (Get-Item -LiteralPath $regPath).GetValue('')
            if ($registered -and $registered -ne $manifest) { throw 'Chrome has a different Piko host registered.' }
        }
        $bin = Join-Path $base 'bin'
        $null = New-Item -ItemType Directory -Force $bin
        $launcher = Join-Path $bin 'piko.cmd'
        $encoding = New-Object Text.UTF8Encoding($false)
        [IO.File]::WriteAllLines($launcher, @('@echo off', '"%~dp0..\current\node.exe" "%~dp0..\current\cli\piko.ts" %*'), $encoding)
        $hostConfig = @{ name='local.piko.cli'; description='Piko CLI'; path=(Join-Path $current 'native-host.cmd'); type='stdio'; allowed_origins=@('chrome-extension://olpecnmbnegmdboolfnkbmbkkniemgho/') }
        [IO.File]::WriteAllText($manifest, ($hostConfig | ConvertTo-Json), $encoding)
        if (!(Test-Path $regPath)) { $null = New-Item -Force $regPath }
        Set-Item -Path $regPath -Value $manifest
        $userPath = [Environment]::GetEnvironmentVariable('Path','User')
        if (($userPath -split ';') -notcontains $bin) {
            [Environment]::SetEnvironmentVariable('Path', ((@($userPath,$bin) | Where-Object { $_ }) -join ';'), 'User')
        }
        & "$target\node.exe" "$target\cli\windows-switch.ts" $base $target
        if ($LASTEXITCODE) { throw 'Could not activate this release.' }
        Write-Output "Installed $tag. Open a new terminal or run $launcher"
        Write-Output "Chrome > Extensions > Load unpacked: $current\build\extension"
    }
} finally {
    if (Test-Path $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force }
    Remove-Item -LiteralPath $lock
}
