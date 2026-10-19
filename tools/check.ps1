<#
.SYNOPSIS
    Project check for Node / TypeScript projects: typecheck, lint, unit tests.
    Short output, one line per problem. Ends with CHECK: PASS or CHECK: FAIL (exit 0 / 1).

.EXAMPLE
    tools\check.cmd          check everything
    tools\check.cmd -Fix     let the linter fix what it can, then check
#>
param([switch]$Fix)

$ErrorActionPreference = "Continue"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $Root
[Environment]::CurrentDirectory = $Root
$env:CI = "true"; $env:FORCE_COLOR = "0"; $env:NO_COLOR = "1"; $env:NEXT_TELEMETRY_DISABLED = "1"

function Strip([string]$s) { $s -replace '\x1b\[[0-9;]*[A-Za-z]', '' }
if (-not (Test-Path "package.json")) { Write-Output "CHECK: ERROR no package.json here"; exit 2 }
$pkg = Get-Content "package.json" -Raw | ConvertFrom-Json
$hasDeps = ($pkg.dependencies -and @($pkg.dependencies.PSObject.Properties).Count) -or ($pkg.devDependencies -and @($pkg.devDependencies.PSObject.Properties).Count)
if ($hasDeps -and -not (Test-Path "node_modules")) { Write-Output "CHECK: ERROR node_modules missing, run: npm install"; exit 2 }
$scripts = (Get-Content "package.json" -Raw | ConvertFrom-Json).scripts
$failed = $false

# 1. Typecheck (TypeScript projects only)
if ((Test-Path "tsconfig.json") -and (Test-Path "node_modules\typescript\bin\tsc")) {
    $out = @(& node "node_modules\typescript\bin\tsc" --noEmit -p . 2>&1 | ForEach-Object { Strip "$_" })
    if ($LASTEXITCODE -ne 0) {
        $failed = $true
        $errs = @($out | Where-Object { $_ -match 'error TS\d+' })
        Write-Output "TYPES: FAIL ($($errs.Count) errors)"
        $errs | Select-Object -First 20 | ForEach-Object { Write-Output "  $($_.Trim())" }
    } else { Write-Output "TYPES: ok" }
} else { Write-Output "TYPES: skipped (no tsconfig.json or typescript)" }

# 2. Lint (the project's own "lint" script)
if ($scripts.lint) {
    $lintArgs = @("run", "lint", "--silent")
    if ($Fix) { $lintArgs += @("--", "--fix") }
    $out = @(& npm.cmd @lintArgs 2>&1 | ForEach-Object { Strip "$_" })
    if ($LASTEXITCODE -ne 0) {
        $failed = $true
        Write-Output "LINT: FAIL"
        $file = ""
        $lines = foreach ($l in $out) {
            if ($l -match '^(\./|[A-Za-z]:\\|/)\S+') { $file = $l.Trim() }
            elseif ($l -match '^\s*(\d+):\d+\s+(Error|error):?\s+(.*)$') { "  ${file}:$($Matches[1]) $($Matches[3].Trim())" }
        }
        if (-not $lines) { $lines = $out | Where-Object { $_ -match '\S' } | Select-Object -Last 10 | ForEach-Object { "  $_" } }
        $lines | Select-Object -First 25 | ForEach-Object { Write-Output $_ }
    } else { Write-Output "LINT: ok" }
} else { Write-Output "LINT: skipped (no lint script in package.json)" }

# 3. Unit tests (the project's own "test" script, must run once and exit)
if ($scripts.test) {
    $out = @(& npm.cmd run test --silent 2>&1 | ForEach-Object { Strip "$_" })
    $code = $LASTEXITCODE
    $summary = ($out | Where-Object { $_ -match '^\s*Tests\s+\d' } | Select-Object -Last 1)
    if (-not $summary) { $summary = (@($out | Where-Object { $_ -match '^\W*(tests|pass|fail)\s+\d+\s*$' } | ForEach-Object { ($_ -replace '^\W*', '').Trim() }) -join ', ') }
    if ($summary) { $summary = $summary.Trim() -replace '\s{2,}', ' ' }
    if ($code -ne 0) {
        $failed = $true
        Write-Output "TESTS: FAIL $summary"
        $out | Where-Object { $_ -match '\bFAIL\b|AssertionError|Error:|expected .* to ' } | ForEach-Object { $_.Trim() } |
            Select-Object -Unique -First 20 | ForEach-Object { Write-Output "  $_" }
    } else { Write-Output "TESTS: ok $summary" }
} else { Write-Output "TESTS: skipped (no test script in package.json)" }

if ($failed) { Write-Output "CHECK: FAIL"; exit 1 }
Write-Output "CHECK: PASS"
exit 0
