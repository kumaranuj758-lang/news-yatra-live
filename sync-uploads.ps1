param(
    [string]$Repo = "kumaranuj758-lang/news-yatra-live",
    [string]$BaseDir = $PSScriptRoot
)

$ErrorActionPreference = "Stop"
$OutputRoot = Join-Path $BaseDir "output"
New-Item -ItemType Directory -Force -Path $OutputRoot | Out-Null

$assets = @()
$ghCmd = Get-Command gh -ErrorAction SilentlyContinue
if ($ghCmd) {
    $jsonText = & gh release view live-latest --repo $Repo --json assets 2>$null
    if ($LASTEXITCODE -eq 0 -and $jsonText) {
        $parsed = $jsonText | ConvertFrom-Json
        $assets = $parsed.assets | ForEach-Object {
            [PSCustomObject]@{ name = $_.name; url = $_.url; size = $_.size }
        }
    }
}

if (-not $assets -or $assets.Count -eq 0) {
    $headers = @{ "User-Agent" = "NewsYatraSync/1.0" }
    if ($env:GITHUB_TOKEN) { $headers["Authorization"] = "Bearer $($env:GITHUB_TOKEN)" }
    $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/tags/live-latest" -Headers $headers
    $assets = $rel.assets | ForEach-Object {
        [PSCustomObject]@{ name = $_.name; url = $_.browser_download_url; size = $_.size }
    }
}

$downloaded = 0
$skipped = 0

foreach ($asset in $assets) {
    if ($asset.name -match '^upload_(\d{4}-\d{2}-\d{2})_(morning|afternoon|evening)\.mp4$') {
        $dateStr = $Matches[1]
        $sessionStr = $Matches[2]
        $targetDir = Join-Path $OutputRoot "${dateStr}_${sessionStr}"
        New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
        $destFile = Join-Path $targetDir $asset.name

        if (Test-Path $destFile) {
            Write-Host "[SKIP] Already exists: $destFile"
            $skipped++
            continue
        }

        Write-Host "[DOWNLOAD] $($asset.name) -> $destFile"
        if ($ghCmd) {
            & gh release download live-latest --repo $Repo -p $asset.name -D $targetDir --clobber
            if ($LASTEXITCODE -ne 0) { throw "gh release download failed for $($asset.name)" }
        } else {
            Invoke-WebRequest -Uri $asset.url -OutFile $destFile -UseBasicParsing
        }
        $downloaded++
    }
}

Write-Host ""
Write-Host "=== News Yatra Sync Summary ==="
Write-Host "Downloaded: $downloaded | Skipped: $skipped"
