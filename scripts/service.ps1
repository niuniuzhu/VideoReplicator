param([ValidateSet('start', 'stop')][string]$Action)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$stateFile = Join-Path $projectRoot 'data\server-process.json'
$python = Join-Path $projectRoot '.venv\Scripts\python.exe'
Set-Location -LiteralPath $projectRoot

# Compare start time as well as PID: Windows can reuse a terminated PID.
$server = $null
if (Test-Path -LiteralPath $stateFile) {
    $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    $candidate = Get-Process -Id $state.pid -ErrorAction SilentlyContinue
    if ($candidate -and $candidate.StartTime.ToUniversalTime().Ticks.ToString() -eq $state.started) {
        $server = $candidate
    }
}

if ($Action -eq 'stop') {
    if ($server) {
        # Include the child interpreter created by the Windows venv launcher.
        & taskkill.exe /PID $server.Id /T /F
        if ($LASTEXITCODE -ne 0) { throw 'Failed to stop the server.' }
        Write-Host 'Server stopped.'
    } else {
        Write-Host 'No server started by these scripts is running.'
    }
    Remove-Item -LiteralPath $stateFile -Force -ErrorAction SilentlyContinue
    exit 0
}

if ($server) {
    Write-Host "Server is already running (PID $($server.Id))."
    exit 0
}
if (!(Test-Path -LiteralPath $python)) { throw 'Missing .venv. Follow the installation steps in README.md.' }
if (Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue) {
    throw 'Port 8765 is already in use. Stop the existing server first.'
}
New-Item -ItemType Directory -Path (Join-Path $projectRoot 'data') -Force | Out-Null
$server = Start-Process -FilePath $python -ArgumentList '-m', 'videoreplicator', 'serve', '--no-browser' `
    -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $projectRoot 'data\server.stdout.log') `
    -RedirectStandardError (Join-Path $projectRoot 'data\server.stderr.log')
@{ pid = $server.Id; started = $server.StartTime.ToUniversalTime().Ticks.ToString() } |
    ConvertTo-Json | Set-Content -LiteralPath $stateFile
Start-Sleep -Seconds 2
$server.Refresh()
if ($server.HasExited) {
    Remove-Item -LiteralPath $stateFile -Force
    throw 'Server exited. Check data\server.stderr.log.'
}
Write-Host "Server started (PID $($server.Id)): http://127.0.0.1:8765"
Write-Host 'Logs: data\server.stdout.log and data\server.stderr.log'
