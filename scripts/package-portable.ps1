param(
  [Parameter(Mandatory = $true)][string]$SourceDir,
  [Parameter(Mandatory = $true)][string]$DestinationZip
)

# 不使用 Windows 自带的 tar.exe 写 zip：本机 bsdtar 会把中文文件名写坏。
# .NET 的 ZipFile 明确按 UTF-8 写入条目名，Explorer / 7-Zip / PowerShell 都能正确解压。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$source = (Resolve-Path -LiteralPath $SourceDir).Path.TrimEnd('\')
if (Test-Path -LiteralPath $DestinationZip) {
  Remove-Item -LiteralPath $DestinationZip -Force
}

[System.IO.Compression.ZipFile]::CreateFromDirectory(
  $source,
  $DestinationZip,
  [System.IO.Compression.CompressionLevel]::Optimal,
  $true,
  [System.Text.Encoding]::UTF8
)
