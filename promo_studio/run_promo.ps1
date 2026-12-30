[CmdletBinding()]
param(
    [ValidateSet("draft", "final", "preview")]
    [string]$Mode = "draft",

    [string]$Storyboard = "",

    [switch]$SkipCapture,

    [string]$Audio = "",

    [int]$Bpm = 0,

    [double]$Duration = 0,

    [string]$Out = ""
)

$ErrorActionPreference = "Stop"

$StudioDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $StudioDir

if (-not $Storyboard) {
    $StoryboardPath = Join-Path $StudioDir "storyboard.json"
} else {
    if ([System.IO.Path]::IsPathRooted($Storyboard)) {
        $StoryboardPath = $Storyboard
    } else {
        $StoryboardPath = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $Storyboard))
    }
}

if (-not (Test-Path -LiteralPath $StoryboardPath)) {
    throw "Storyboard introuvable : $StoryboardPath"
}

function Invoke-Electron {
    param([string[]]$Arguments)
    $cliJs = Join-Path $ProjectRoot "node_modules\electron\cli.js"
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd -and (Test-Path -LiteralPath $cliJs)) {
        & $nodeCmd.Source $cliJs @Arguments | Out-Host
        return $LASTEXITCODE
    }
    $cmd = Join-Path $ProjectRoot "node_modules\.bin\electron.cmd"
    if (Test-Path -LiteralPath $cmd) {
        & $cmd @Arguments | Out-Host
        return $LASTEXITCODE
    }
    throw "Electron introuvable dans node_modules. Lancez npm install a la racine du projet."
}

if ($Mode -eq "preview") {
    $previewScript = Join-Path $StudioDir "preview_server.js"
    $port = 4173
    $previewUrl = "http://127.0.0.1:$port/promo.html?preview=1&storyboard=/api/storyboard"

    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) {
        $nodeArgs = @($previewScript, "--storyboard", $StoryboardPath, "--port", "$port")
        if ($Bpm -gt 0) {
            $nodeArgs += @("--bpm", "$Bpm")
        }
        Write-Host "[PromoStudio] Demarrage du Studio Interactif sur $previewUrl"
        Start-Job -ScriptBlock {
            param($u)
            Start-Sleep -Milliseconds 900
            Start-Process $u
        } -ArgumentList $previewUrl | Out-Null

        & $nodeCmd.Source @nodeArgs
        exit $LASTEXITCODE
    }

    $pythonExe = Join-Path $ProjectRoot "python_runtime\python.exe"
    if (-not (Test-Path -LiteralPath $pythonExe)) {
        throw "Ni Node ni python_runtime/python.exe n'ont ete trouves pour lancer le serveur preview."
    }
    Write-Host "[PromoStudio] Demarrage du serveur preview Python sur http://127.0.0.1:$port/promo.html?preview=1"
    Start-Process "http://127.0.0.1:$port/promo.html?preview=1"
    Push-Location $StudioDir
    try {
        & $pythonExe -m http.server $port --bind 127.0.0.1
    } finally {
        Pop-Location
    }
    exit $LASTEXITCODE
}

if (-not $SkipCapture) {
    Write-Host "[PromoStudio] Etape 1/2 : Capture automatique de SoundStash (1920x1080)..."
    $captureScript = Join-Path $StudioDir "capture_app.js"
    $capArgs = @($captureScript, "--storyboard", $StoryboardPath)
    $capExit = Invoke-Electron -Arguments $capArgs
    if ($capExit -ne 0) {
        throw "La phase de capture a echoue (code $capExit)."
    }
} else {
    Write-Host "[PromoStudio] Etape 1/2 : Capture ignoree (-SkipCapture)."
}

Write-Host "[PromoStudio] Etape 2/2 : Compilation MP4 ($Mode)..."
$renderScript = Join-Path $StudioDir "render_video.js"
$renderArgs = @($renderScript, "--storyboard", $StoryboardPath, "--$Mode")

if ($Audio) {
    $audioFull = if ([System.IO.Path]::IsPathRooted($Audio)) {
        $Audio
    } else {
        [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $Audio))
    }
    $renderArgs += @("--audio", $audioFull)
}

if ($Bpm -gt 0) {
    $renderArgs += @("--bpm", "$Bpm")
}

if ($Duration -gt 0) {
    $renderArgs += @("--duration", "$Duration")
}

if ($Out) {
    $outFull = if ([System.IO.Path]::IsPathRooted($Out)) {
        $Out
    } else {
        [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $Out))
    }
    $renderArgs += @("--out", $outFull)
}

$renderExit = Invoke-Electron -Arguments $renderArgs
if ($renderExit -ne 0) {
    throw "La compilation MP4 a echoue (code $renderExit)."
}
