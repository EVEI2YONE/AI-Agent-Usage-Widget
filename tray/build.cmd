@echo off
rem Builds tray\AgentUsageTray.exe with the .NET Framework 4 C# compiler (C# 5). No other dependencies.
setlocal
set "FX=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319"
set "CSC=%FX%\csc.exe"
set "HERE=%~dp0"

if not exist "%CSC%" (
  echo build: csc.exe not found at "%CSC%" 1>&2
  exit /b 1
)

"%CSC%" /nologo /target:winexe /optimize+ /platform:anycpu /langversion:5 ^
  /out:"%HERE%AgentUsageTray.exe" ^
  /reference:"%FX%\System.Windows.Forms.dll" ^
  /reference:"%FX%\System.Drawing.dll" ^
  /reference:"%FX%\System.Web.Extensions.dll" ^
  /reference:"%FX%\System.Core.dll" ^
  "%HERE%AgentUsageTray.cs"
exit /b %ERRORLEVEL%
