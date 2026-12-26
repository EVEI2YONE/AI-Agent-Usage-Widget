Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$cliPath = Join-Path $repoRoot 'src\cli.js'
if (-not (Test-Path -LiteralPath $cliPath)) {
  [Console]::Error.WriteLine('Usage CLI not found.')
  exit 1
}

function Find-NodeRuntime {
  $nodeCmd = Get-Command -Name 'node' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($nodeCmd -and $nodeCmd.Source) {
    return @{ Path = $nodeCmd.Source; IsElectron = $false }
  }

  $userProfile = [Environment]::GetEnvironmentVariable('USERPROFILE')
  if ($userProfile) {
    $codexNode = Join-Path $userProfile '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
    if (Test-Path -LiteralPath $codexNode) {
      return @{ Path = $codexNode; IsElectron = $false }
    }
  }

  $localAppData = [Environment]::GetEnvironmentVariable('LOCALAPPDATA')
  if ($localAppData) {
    $codeExe = Join-Path $localAppData 'Programs\Microsoft VS Code\Code.exe'
    if (Test-Path -LiteralPath $codeExe) {
      return @{ Path = $codeExe; IsElectron = $true }
    }
  }

  return $null
}

function Format-WindowsArgument {
  param([AllowNull()][AllowEmptyString()][string]$Value)
  if ($null -eq $Value -or $Value.Length -eq 0) {
    return '""'
  }
  if ($Value -notmatch '[\s"]') {
    return $Value
  }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append([char]'"')
  $backslashes = 0
  foreach ($ch in $Value.ToCharArray()) {
    if ($ch -eq [char]'\') {
      $backslashes += 1
    } elseif ($ch -eq [char]'"') {
      [void]$sb.Append([char]'\', ($backslashes * 2 + 1))
      [void]$sb.Append([char]'"')
      $backslashes = 0
    } else {
      if ($backslashes -gt 0) {
        [void]$sb.Append([char]'\', $backslashes)
        $backslashes = 0
      }
      [void]$sb.Append($ch)
    }
  }
  if ($backslashes -gt 0) {
    [void]$sb.Append([char]'\', ($backslashes * 2))
  }
  [void]$sb.Append([char]'"')
  return $sb.ToString()
}

$runtime = Find-NodeRuntime
if ($null -eq $runtime) {
  [Console]::Error.WriteLine('No Node.js runtime found.')
  exit 1
}

if (-not $runtime.IsElectron) {
  & $runtime.Path $cliPath @args
  $exitCode = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 1 }
  exit $exitCode
}

$prevElectron = [Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'Process')
$hadElectron = $null -ne $prevElectron
$exitCode = 1
$stdout = ''
$stderr = ''

try {
  [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', '1', 'Process')

  $allArgs = @($cliPath) + @($args)
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $runtime.Path
  $psi.Arguments = ($allArgs | ForEach-Object { Format-WindowsArgument $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

  $proc = [System.Diagnostics.Process]::Start($psi)
  if ($null -eq $proc) {
    [Console]::Error.WriteLine('Failed to start Node runtime.')
  } else {
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()
    $proc.WaitForExit()
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    $exitCode = $proc.ExitCode
    $proc.Dispose()
  }
} finally {
  if ($hadElectron) {
    [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', $prevElectron, 'Process')
  } else {
    [Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', $null, 'Process')
  }
}

if ($stdout) {
  [Console]::Out.Write($stdout)
}
if ($stderr) {
  [Console]::Error.Write($stderr)
}
exit $exitCode
