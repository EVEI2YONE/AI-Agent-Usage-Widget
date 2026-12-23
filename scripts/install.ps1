Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$repoRoot = Split-Path -Parent $PSScriptRoot
$packageJsonPath = Join-Path $repoRoot 'package.json'
if (-not (Test-Path -LiteralPath $packageJsonPath)) {
  throw "package.json not found at $packageJsonPath"
}

$pkg = Get-Content -LiteralPath $packageJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
$publisher = [string]$pkg.publisher
$name = [string]$pkg.name
$version = [string]$pkg.version
$displayName = [string]$pkg.displayName
$description = [string]$pkg.description
$vscodeEngine = [string]$pkg.engines.vscode

if (-not $publisher -or -not $name -or -not $version) {
  throw 'package.json must define publisher, name, and version.'
}

$vsixPath = Join-Path $repoRoot "$name-$version.vsix"
if (Test-Path -LiteralPath $vsixPath) {
  Remove-Item -LiteralPath $vsixPath -Force
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$escPublisher = [System.Security.SecurityElement]::Escape($publisher)
$escName = [System.Security.SecurityElement]::Escape($name)
$escVersion = [System.Security.SecurityElement]::Escape($version)
$escDisplayName = [System.Security.SecurityElement]::Escape($displayName)
$escDescription = [System.Security.SecurityElement]::Escape($description)
$escEngine = [System.Security.SecurityElement]::Escape($vscodeEngine)

$contentTypesXml = @'
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="vsixmanifest" ContentType="text/xml" />
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="svg" ContentType="image/svg+xml" />
  <Default Extension="md" ContentType="text/markdown" />
</Types>
'@

$manifestXml = @"
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="$escName" Version="$escVersion" Publisher="$escPublisher" />
    <DisplayName>$escDisplayName</DisplayName>
    <Description xml:space="preserve">$escDescription</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="$escEngine" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace,ui" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>
"@

function Add-ZipTextEntry {
  param(
    [Parameter(Mandatory = $true)][System.IO.Compression.ZipArchive]$Archive,
    [Parameter(Mandatory = $true)][string]$EntryName,
    [Parameter(Mandatory = $true)][string]$Content
  )
  $normalized = $EntryName -replace '\\', '/'
  $entry = $Archive.CreateEntry($normalized, [System.IO.Compression.CompressionLevel]::Optimal)
  $stream = $entry.Open()
  try {
    $bytes = $utf8NoBom.GetBytes($Content)
    $stream.Write($bytes, 0, $bytes.Length)
  } finally {
    $stream.Dispose()
  }
}

function Add-ZipFileEntry {
  param(
    [Parameter(Mandatory = $true)][System.IO.Compression.ZipArchive]$Archive,
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [Parameter(Mandatory = $true)][string]$EntryName
  )
  $normalized = $EntryName -replace '\\', '/'
  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
    $Archive,
    $SourcePath,
    $normalized,
    [System.IO.Compression.CompressionLevel]::Optimal
  ) | Out-Null
}

function Add-ZipDirectory {
  param(
    [Parameter(Mandatory = $true)][System.IO.Compression.ZipArchive]$Archive,
    [Parameter(Mandatory = $true)][string]$DirPath,
    [Parameter(Mandatory = $true)][string]$EntryPrefix
  )
  if (-not (Test-Path -LiteralPath $DirPath)) {
    throw "Required directory not found: $DirPath"
  }
  $rootFull = [System.IO.Path]::GetFullPath($DirPath).TrimEnd('\', '/')
  $files = Get-ChildItem -LiteralPath $DirPath -Recurse -File
  foreach ($file in $files) {
    $rel = $file.FullName.Substring($rootFull.Length).TrimStart('\', '/')
    $entryName = "$EntryPrefix/$rel" -replace '\\', '/'
    Add-ZipFileEntry -Archive $Archive -SourcePath $file.FullName -EntryName $entryName
  }
}

$zip = [System.IO.Compression.ZipFile]::Open($vsixPath, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  Add-ZipTextEntry -Archive $zip -EntryName '[Content_Types].xml' -Content $contentTypesXml
  Add-ZipTextEntry -Archive $zip -EntryName 'extension.vsixmanifest' -Content $manifestXml

  foreach ($relFile in @('package.json', 'extension.js', 'README.md')) {
    $srcPath = Join-Path $repoRoot $relFile
    if (-not (Test-Path -LiteralPath $srcPath)) {
      throw "Required file not found: $srcPath"
    }
    Add-ZipFileEntry -Archive $zip -SourcePath $srcPath -EntryName "extension/$relFile"
  }

  $snapshotJs = Join-Path $repoRoot 'src\snapshot.js'
  if (-not (Test-Path -LiteralPath $snapshotJs)) {
    throw "Required file not found: $snapshotJs"
  }

  $cliJs = Join-Path $repoRoot 'src\cli.js'
  if (-not (Test-Path -LiteralPath $cliJs)) {
    throw "Required file not found: $cliJs"
  }

  Add-ZipDirectory -Archive $zip -DirPath (Join-Path $repoRoot 'src') -EntryPrefix 'extension/src'
  Add-ZipDirectory -Archive $zip -DirPath (Join-Path $repoRoot 'media') -EntryPrefix 'extension/media'
} finally {
  $zip.Dispose()
}

if (-not (Test-Path -LiteralPath $vsixPath)) {
  throw "Failed to create VSIX at $vsixPath"
}

Write-Host "Built $vsixPath"

$codeCmd = Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\bin\code.cmd'
if (-not (Test-Path -LiteralPath $codeCmd)) {
  throw "VS Code CLI not found at $codeCmd"
}

& $codeCmd --install-extension $vsixPath --force
if ($LASTEXITCODE -ne 0) {
  throw "VS Code failed to install extension (exit code $LASTEXITCODE)."
}

Write-Host "Installed $publisher.$name@$version into VS Code."
