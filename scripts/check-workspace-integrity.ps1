$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$showHelp = $false
$dryRun = $false
$jsonMode = $false
$projectNameArg = $null

for ($i = 0; $i -lt $args.Count; $i++) {
    $a = [string]$args[$i]
    if ($a -eq '--help' -or $a -eq '-Help' -or $a -eq '-h') {
        $showHelp = $true
    } elseif ($a -eq '--dry-run' -or $a -eq '-DryRun') {
        $dryRun = $true
    } elseif ($a -eq '--json' -or $a -eq '-Json') {
        $jsonMode = $true
    } elseif ($a -eq '--project-root' -or $a -eq '-ProjectRoot' -or $a -eq '--workspace-root' -or $a -eq '-WorkspaceRoot') {
        if ($i + 1 -ge $args.Count) {
            [Console]::Error.WriteLine("Missing value for argument: $a")
            exit 1
        }
        $i++
        $ProjectRoot = [string]$args[$i]
    } elseif ($a -eq '--project-name' -or $a -eq '-ProjectName') {
        if ($i + 1 -ge $args.Count) {
            [Console]::Error.WriteLine("Missing value for argument: $a")
            exit 1
        }
        $i++
        $projectNameArg = [string]$args[$i]
    } else {
        [Console]::Error.WriteLine("Unknown argument: $a")
        exit 1
    }
}

if ($projectNameArg) {
    $candidate = Join-Path -Path $ProjectRoot -ChildPath $projectNameArg
    if (Test-Path -LiteralPath $candidate) {
        $ProjectRoot = $candidate
    }
}

if ($showHelp) {
    Write-Output 'CampusStream Repository Structure & Integrity Check (scripts/check-workspace-integrity.ps1)'
    Write-Output 'Verifies required CampusStream repository directories/files exist, checks for unexpected'
    Write-Output 'root artifacts, and confirms zero .agents directories exist inside the repository.'
    Write-Output ''
    Write-Output 'Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-workspace-integrity.ps1 [--json] [--project-root <path>] [--dry-run]'
    exit 0
}

if ($dryRun) {
    Write-Output 'CampusStream Repository Structure & Integrity Check (DRY RUN)'
    Write-Output "ProjectRoot:     $ProjectRoot"
    exit 0
}

$requiredDirs = @(
    'network',
    'transport',
    'host-agent',
    'client-win',
    'client-mobile',
    'client-harmony',
    'apps/windows-desktop',
    'apps/android-client'
)

$requiredFiles = @(
    'LICENSE',
    'README.md',
    'package.json',
    'pyproject.toml'
)

$allowedTopLevelEntries = @(
    '.git',
    '.github',
    '.gitignore',
    '.pytest_cache',
    '.venv',
    'LICENSE',
    'README.md',
    'THIRD_PARTY_NOTICES.md',
    'apps',
    'benchmarks',
    'client-harmony',
    'client-mobile',
    'client-shared',
    'client-win',
    'dist',
    'docs',
    'e2e_tests',
    'host-agent',
    'network',
    'node_modules',
    'package-lock.json',
    'package.json',
    'pyproject.toml',
    'scripts',
    'super-screen',
    'tools',
    'transport',
    'unit_tests',
    'uv.lock',
    'vendor'
)

$allowedSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
foreach ($entryName in $allowedTopLevelEntries) {
    [void]$allowedSet.Add($entryName)
}

$requiredMissing = New-Object System.Collections.Generic.List[string]
$unexpectedEntries = New-Object System.Collections.Generic.List[string]
$typeMismatches = New-Object System.Collections.Generic.List[string]
$agentsMatches = New-Object System.Collections.Generic.List[string]

$projectExists = Test-Path -LiteralPath $ProjectRoot -PathType Container

if ($projectExists) {
    foreach ($relDir in $requiredDirs) {
        $fullDir = Join-Path -Path $ProjectRoot -ChildPath ($relDir -replace '/', '\')
        if (-not (Test-Path -LiteralPath $fullDir)) {
            $requiredMissing.Add($relDir)
        } elseif (-not (Test-Path -LiteralPath $fullDir -PathType Container)) {
            $typeMismatches.Add("Expected directory but found file: $relDir")
        }
    }

    foreach ($relFile in $requiredFiles) {
        $fullFile = Join-Path -Path $ProjectRoot -ChildPath $relFile
        if (-not (Test-Path -LiteralPath $fullFile)) {
            $requiredMissing.Add($relFile)
        } elseif (Test-Path -LiteralPath $fullFile -PathType Container) {
            $typeMismatches.Add("Expected file but found directory: $relFile")
        }
    }

    $topEntries = @(Get-ChildItem -LiteralPath $ProjectRoot -Force)
    foreach ($entry in $topEntries) {
        if (-not $allowedSet.Contains($entry.Name)) {
            $unexpectedEntries.Add($entry.Name)
        }
    }

    $foundAgents = @(Get-ChildItem -LiteralPath $ProjectRoot -Recurse -Filter '.agents' -Force -ErrorAction SilentlyContinue)
    foreach ($a in $foundAgents) {
        $agentsMatches.Add($a.FullName)
    }
}

$passed = (
    $projectExists -and
    ($requiredMissing.Count -eq 0) -and
    ($unexpectedEntries.Count -eq 0) -and
    ($typeMismatches.Count -eq 0) -and
    ($agentsMatches.Count -eq 0)
)

$result = [ordered]@{
    ok = $passed
    projectRoot = $ProjectRoot
    projectExists = $projectExists
    requiredMissing = @($requiredMissing)
    unexpectedEntries = @($unexpectedEntries)
    typeMismatches = @($typeMismatches)
    agentsMatchesInProject = @($agentsMatches)
}

if ($jsonMode) {
    $result | ConvertTo-Json -Depth 4
} else {
    Write-Output "ProjectRoot:     $ProjectRoot"
    Write-Output "RequiredMissing: $($requiredMissing.Count)"
    Write-Output "Unexpected:      $($unexpectedEntries.Count)"
    Write-Output "TypeMismatches:  $($typeMismatches.Count)"
    Write-Output "AgentsInProject: $($agentsMatches.Count)"
    Write-Output "Result:          $(if ($passed) { 'PASS' } else { 'FAIL' })"
}

if ($passed) { exit 0 } else { exit 1 }
