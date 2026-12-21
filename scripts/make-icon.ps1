param(
    [string]$SourceImage = ""
)

Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = "Stop"

$rootDir = Split-Path -Parent $PSScriptRoot
$buildDir = Join-Path $rootDir "build"
$uiAssetsDir = Join-Path $rootDir "ui\assets"
$docsAssetsDir = Join-Path $rootDir "docs\assets"
New-Item -ItemType Directory -Force -Path $buildDir, $uiAssetsDir, $docsAssetsDir | Out-Null

$masterPng = Join-Path $buildDir "icon-master.png"

function New-SquirclePath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

# Optional one-time import from a full-frame source image (crops centered squircle to transparent 512x512 PNG)
if ($SourceImage -and (Test-Path $SourceImage)) {
    $srcBmp = [System.Drawing.Bitmap]::new($SourceImage)
    $w = $srcBmp.Width
    $h = $srcBmp.Height
    $midY = [int]($h / 2)
    $midX = [int]($w / 2)

    $left = 0; for ($x = 0; $x -lt $w; $x++) { $c = $srcBmp.GetPixel($x, $midY); if (($c.R + $c.G + $c.B) / 3 -gt 24) { $left = $x; break } }
    $right = $w - 1; for ($x = $w - 1; $x -ge 0; $x--) { $c = $srcBmp.GetPixel($x, $midY); if (($c.R + $c.G + $c.B) / 3 -gt 24) { $right = $x; break } }
    $top = 0; for ($y = 0; $y -lt $h; $y++) { $c = $srcBmp.GetPixel($midX, $y); if (($c.R + $c.G + $c.B) / 3 -gt 24) { $top = $y; break } }
    $bottom = $h - 1; for ($y = $h - 1; $y -ge 0; $y--) { $c = $srcBmp.GetPixel($midX, $y); if (($c.R + $c.G + $c.B) / 3 -gt 24) { $bottom = $y; break } }

    # Pull 2px inside the outer jpeg rim and render with a clean crisp anti-aliased squircle mask
    $cropLeft = [Math]::Max(0, $left + 1)
    $cropTop = [Math]::Max(0, $top + 1)
    $cropSize = [Math]::Min($right - $left - 1, $bottom - $top - 1)

    $masterSize = 512
    $pad = 12
    $drawSize = $masterSize - (2 * $pad)
    $radius = [float]($drawSize * 0.225)

    $outBmp = New-Object System.Drawing.Bitmap($masterSize, $masterSize, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($outBmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $clipPath = New-SquirclePath $pad $pad $drawSize $drawSize $radius
    $g.SetClip($clipPath)
    $srcRect = New-Object System.Drawing.Rectangle($cropLeft, $cropTop, $cropSize, $cropSize)
    $dstRect = New-Object System.Drawing.Rectangle($pad, $pad, $drawSize, $drawSize)
    $g.DrawImage($srcBmp, $dstRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
    $g.ResetClip()

    # Subtle specular hairline rim matching the obsidian aesthetic
    $rimPath = New-SquirclePath ($pad + 1) ($pad + 1) ($drawSize - 2) ($drawSize - 2) ($radius - 1)
    $rimBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF(0, [float]$pad)),
        (New-Object System.Drawing.PointF(0, [float]($pad + $drawSize))),
        [System.Drawing.Color]::FromArgb(64, 255, 255, 255),
        [System.Drawing.Color]::FromArgb(18, 255, 255, 255)
    )
    $rimPen = New-Object System.Drawing.Pen($rimBrush, 2.0)
    $g.DrawPath($rimPen, $rimPath)

    $outBmp.Save($masterPng, [System.Drawing.Imaging.ImageFormat]::Png)
    $rimPen.Dispose(); $rimBrush.Dispose(); $rimPath.Dispose(); $clipPath.Dispose()
    $g.Dispose(); $outBmp.Dispose(); $srcBmp.Dispose()
    Write-Output "Master PNG created: $masterPng"
}

if (-not (Test-Path $masterPng)) {
    throw "Master icon bulunamadi: $masterPng"
}

$master = [System.Drawing.Bitmap]::new($masterPng)
$sizes = @(16, 24, 32, 48, 64, 128, 256)

foreach ($size in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.DrawImage($master, (New-Object System.Drawing.Rectangle(0, 0, $size, $size)))
    $file = Join-Path $buildDir ("icon-{0}.png" -f $size)
    $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose()
    $bmp.Dispose()
}
$master.Dispose()

# Keep UI runtime icon and README docs logo in sync with single source of truth
Copy-Item -Force (Join-Path $buildDir "icon-256.png") (Join-Path $uiAssetsDir "app-icon.png")
Copy-Item -Force (Join-Path $buildDir "icon-256.png") (Join-Path $docsAssetsDir "logo.png")
Write-Output "Tek kaynakli PNG ikonlar hazir: $buildDir, $uiAssetsDir, $docsAssetsDir"
