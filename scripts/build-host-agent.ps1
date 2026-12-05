$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$SpecPath = Join-Path $RepoRoot 'host-agent\campus_host_agent.spec'
$BuildDistDir = Join-Path $RepoRoot 'dist\host-agent-build'
$WorkDir = Join-Path $RepoRoot 'dist\host-agent-work'
$OutBinDir = Join-Path $RepoRoot 'dist\host-agent-bin'

$showHelp = $false
$dryRun = $false
$skipBuild = $false

foreach ($arg in $args) {
    $a = [string]$arg
    if ($a -eq '--help' -or $a -eq '-Help' -or $a -eq '-h') {
        $showHelp = $true
    } elseif ($a -eq '--dry-run' -or $a -eq '-DryRun') {
        $dryRun = $true
    } elseif ($a -eq '--skip-build' -or $a -eq '-SkipBuild') {
        $skipBuild = $true
    } else {
        throw "Unknown argument: $a"
    }
}

if ($showHelp) {
    Write-Output 'CampusStream Host Agent PyInstaller Builder (scripts/build-host-agent.ps1)'
    Write-Output 'Builds host-agent/campus_host_agent.spec into dist/host-agent-bin/ and runs a stripped-PATH CRPC stdio self-test.'
    Write-Output 'Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-host-agent.ps1 [--help] [--dry-run] [--skip-build]'
    exit 0
}

if ($dryRun) {
    Write-Output 'CampusStream Host Agent PyInstaller Builder (DRY RUN)'
    Write-Output "RepoRoot:  $RepoRoot"
    Write-Output "SpecPath:  $SpecPath"
    Write-Output "OutBinDir: $OutBinDir"
    Write-Output "SkipBuild: $skipBuild"
    exit 0
}

function Resolve-UvPath {
    $cmd = Get-Command uv -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) {
        return $cmd.Source
    }
    $candidates = @(
        (Join-Path $env:USERPROFILE '.local\bin\uv.exe'),
        (Join-Path $env:USERPROFILE '.cargo\bin\uv.exe'),
        (Join-Path $env:LOCALAPPDATA 'uv\uv.exe')
    )
    foreach ($cand in $candidates) {
        if ($cand -and (Test-Path -LiteralPath $cand)) {
            return $cand
        }
    }
    throw 'Could not locate uv executable in PATH or %USERPROFILE%\.local\bin\uv.exe'
}

function Read-ExactBytes {
    param(
        [System.IO.Stream]$Stream,
        [int]$Count
    )
    $buf = New-Object byte[] $Count
    $offset = 0
    while ($offset -lt $Count) {
        $read = $Stream.Read($buf, $offset, $Count - $offset)
        if ($read -le 0) {
            throw "Unexpected EOF while reading CRPC frame ($offset/$Count bytes)"
        }
        $offset += $read
    }
    return ,$buf
}

function Skip-ExactBytes {
    param(
        [System.IO.Stream]$Stream,
        [int]$Count
    )
    $scratch = New-Object byte[] 65536
    $remaining = $Count
    while ($remaining -gt 0) {
        $toRead = [Math]::Min($remaining, $scratch.Length)
        $read = $Stream.Read($scratch, 0, $toRead)
        if ($read -le 0) {
            throw "Unexpected EOF while skipping CRPC payload ($remaining bytes left)"
        }
        $remaining -= $read
    }
}

function Read-CrpcRpcResponse {
    param(
        [System.IO.Stream]$Stream,
        [int]$ExpectedId
    )
    while ($true) {
        $hdr = Read-ExactBytes -Stream $Stream -Count 16
        $magic = [System.Text.Encoding]::ASCII.GetString($hdr, 0, 4)
        if ($magic -ne 'CRPC') {
            throw "Invalid CRPC magic: '$magic'"
        }
        $ver = [int]$hdr[4]
        if ($ver -ne 1) {
            throw "Unsupported CRPC version: $ver"
        }
        $ftype = [int]$hdr[5]
        $jsonLen = [System.BitConverter]::ToUInt32($hdr, 8)
        $payloadLen = [System.BitConverter]::ToUInt32($hdr, 12)
        $jsonBytes = if ($jsonLen -gt 0) { Read-ExactBytes -Stream $Stream -Count ([int]$jsonLen) } else { [byte[]]@() }
        if ($payloadLen -gt 0) {
            Skip-ExactBytes -Stream $Stream -Count ([int]$payloadLen)
        }
        if ($ftype -eq 1) {
            $jsonText = [System.Text.Encoding]::UTF8.GetString($jsonBytes)
            $obj = $jsonText | ConvertFrom-Json
            if ($null -eq $obj.id -and -not $obj.ok) {
                throw "Host agent returned protocol error: $jsonText"
            }
            if ($null -ne $obj.id -and [int]$obj.id -eq $ExpectedId) {
                return $obj
            }
        }
    }
}

function Send-CrpcCommand {
    param(
        [System.IO.Stream]$InStream,
        [hashtable]$Payload
    )
    $line = (($Payload | ConvertTo-Json -Compress) + "`n")
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($line)
    $InStream.Write($bytes, 0, $bytes.Length)
    $InStream.Flush()
}

if (-not $skipBuild) {
    $uvExe = Resolve-UvPath
    Write-Host "[build-host-agent] Using uv: $uvExe"

    if (Test-Path -LiteralPath $BuildDistDir) {
        Remove-Item -LiteralPath $BuildDistDir -Recurse -Force
    }
    if (Test-Path -LiteralPath $WorkDir) {
        Remove-Item -LiteralPath $WorkDir -Recurse -Force
    }

    Push-Location $RepoRoot
    try {
        & $uvExe run --with pyinstaller pyinstaller --noconfirm --clean --workpath $WorkDir --distpath $BuildDistDir $SpecPath
        if ($LASTEXITCODE -ne 0) {
            throw "PyInstaller build failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }

    $BuiltDir = Join-Path $BuildDistDir 'campus-host-agent'
    $BuiltExe = Join-Path $BuiltDir 'campus-host-agent.exe'
    if (-not (Test-Path -LiteralPath $BuiltExe)) {
        throw "PyInstaller succeeded but missing executable: $BuiltExe"
    }

    if (Test-Path -LiteralPath $OutBinDir) {
        Remove-Item -LiteralPath $OutBinDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $OutBinDir -Force | Out-Null
    Copy-Item -Path (Join-Path $BuiltDir '*') -Destination $OutBinDir -Recurse -Force
}

$TargetExe = Join-Path $OutBinDir 'campus-host-agent.exe'
$TargetInternal = Join-Path $OutBinDir '_internal'
if (-not (Test-Path -LiteralPath $TargetExe)) {
    throw "Missing packaged host-agent executable: $TargetExe"
}
if (-not (Test-Path -LiteralPath $TargetInternal)) {
    throw "Missing PyInstaller _internal directory: $TargetInternal"
}

Write-Host "[build-host-agent] Running stripped-PATH CRPC stdio self-test on $TargetExe ..."

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $TargetExe
$psi.Arguments = '--ipc-mode stdio'
$psi.WorkingDirectory = $OutBinDir
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.EnvironmentVariables['CAMPUS_CORE_ROOT'] = $RepoRoot
$psi.EnvironmentVariables['PATH'] = "$env:SystemRoot\System32;$env:SystemRoot"

$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
$stderrTask = $null
$prevInputEnc = [Console]::InputEncoding

try {
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
    if (-not $proc.Start()) {
        throw "Failed to start $TargetExe"
    }
    $inStream = $proc.StandardInput.BaseStream
} finally {
    [Console]::InputEncoding = $prevInputEnc
}

try {
    $stderrTask = $proc.StandardError.ReadToEndAsync()
    $outStream = $proc.StandardOutput.BaseStream

    Send-CrpcCommand -InStream $inStream -Payload @{ id = 1; cmd = 'ping' }
    $rPing = Read-CrpcRpcResponse -Stream $outStream -ExpectedId 1
    if (-not $rPing.ok -or -not $rPing.result.pong) {
        throw "ping self-test failed: $($rPing | ConvertTo-Json -Compress)"
    }

    Send-CrpcCommand -InStream $inStream -Payload @{ id = 2; cmd = 'list_displays' }
    $rDisp = Read-CrpcRpcResponse -Stream $outStream -ExpectedId 2
    if (-not $rDisp.ok -or @($rDisp.result.displays).Count -lt 1 -or @($rDisp.result.presets).Count -lt 4) {
        throw "list_displays self-test failed: $($rDisp | ConvertTo-Json -Compress)"
    }

    Send-CrpcCommand -InStream $inStream -Payload @{
        id = 3
        cmd = 'start_stream'
        presetId = 'smooth'
        source = 'testpattern'
        encoderMode = 'auto'
        audioSource = 'synthetic'
        audioCodec = 'opus'
        audioFrameMs = 10
    }
    $rStart = Read-CrpcRpcResponse -Stream $outStream -ExpectedId 3
    if (-not $rStart.ok -or -not $rStart.result.video.ok -or -not $rStart.result.audio.ok) {
        throw "start_stream self-test failed: $($rStart | ConvertTo-Json -Compress)"
    }

    Send-CrpcCommand -InStream $inStream -Payload @{ id = 4; cmd = 'stop_stream' }
    $rStop = Read-CrpcRpcResponse -Stream $outStream -ExpectedId 4
    if (-not $rStop.ok) {
        throw "stop_stream self-test failed: $($rStop | ConvertTo-Json -Compress)"
    }

    Send-CrpcCommand -InStream $inStream -Payload @{ id = 5; cmd = 'shutdown' }
    $rShut = Read-CrpcRpcResponse -Stream $outStream -ExpectedId 5
    if (-not $rShut.ok -or -not $rShut.result.shutdown) {
        throw "shutdown self-test failed: $($rShut | ConvertTo-Json -Compress)"
    }

    $inStream.Close()
    if (-not $proc.WaitForExit(5000)) {
        $proc.Kill()
        throw "$TargetExe did not exit within 5s after shutdown"
    }
    if ($proc.ExitCode -ne 0) {
        throw "$TargetExe exited with non-zero code $($proc.ExitCode)"
    }

    $exeSizeMb = [Math]::Round((Get-Item -LiteralPath $TargetExe).Length / 1MB, 2)
    $dirBytes = (Get-ChildItem -LiteralPath $OutBinDir -Recurse -File | Measure-Object -Property Length -Sum).Sum
    $dirSizeMb = [Math]::Round($dirBytes / 1MB, 2)
    Write-Host "[build-host-agent] OK: ping=pong, displays=$(@($rDisp.result.displays).Count), presets=$(@($rDisp.result.presets).Count), video=$($rStart.result.video.encoderMode), audio=$($rStart.result.audio.codec)"
    Write-Host "[build-host-agent] Output: $OutBinDir (exe=${exeSizeMb}MB, total=${dirSizeMb}MB)"
} catch {
    if (-not $proc.HasExited) {
        try { $proc.Kill() } catch {}
    }
    if ($stderrTask) {
        try {
            if ($stderrTask.Wait(1500) -and $stderrTask.Result) {
                Write-Error "[build-host-agent] Child stderr:`n$($stderrTask.Result)"
            }
        } catch {}
    }
    throw
} finally {
    $proc.Dispose()
}
