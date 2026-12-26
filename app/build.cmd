@echo off
rem Builds app\UsageWidget.exe with the .NET Framework 4 C# compiler. No other dependencies.
setlocal
set "FX=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319"
set "CSC=%FX%\csc.exe"
set "HERE=%~dp0"

if not exist "%CSC%" (
  echo build: csc.exe not found at "%CSC%" 1>&2
  exit /b 1
)

"%CSC%" /nologo /target:winexe /optimize+ /platform:anycpu ^
  /out:"%HERE%UsageWidget.exe" ^
  /reference:"%FX%\System.Windows.Forms.dll" ^
  /reference:"%FX%\System.Drawing.dll" ^
  /reference:"%FX%\System.Web.Extensions.dll" ^
  /reference:"%FX%\System.Core.dll" ^
  "%HERE%UsageWidget.cs"
exit /b %ERRORLEVEL%
