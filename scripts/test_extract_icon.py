import json
import os
import subprocess
from pathlib import Path

pkg_ver = json.loads(Path("package.json").read_text(encoding="utf-8")).get("version", "0.0.0")
exe_path = Path("dist") / f"SoundStash Setup {pkg_ver}.exe"
if not exe_path.exists():
    print(f"Installer not found: {exe_path}")
    raise SystemExit(1)

ps_script = rf"""
Add-Type -AssemblyName System.Drawing
$exe = '{exe_path}'
$icon = [System.Drawing.Icon]::ExtractAssociatedIcon($exe)
$bmp = $icon.ToBitmap()
New-Item -ItemType Directory -Force -Path 'scratch' | Out-Null
$dest = 'scratch\extracted_setup_icon.png'
$bmp.Save($dest, [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output "Extracted setup icon size: $($bmp.Width)x$($bmp.Height)"
"""

res = subprocess.run(["powershell", "-NoProfile", "-Command", ps_script], capture_output=True, text=True)
print(res.stdout)
if res.stderr:
    print("Stderr:", res.stderr)
