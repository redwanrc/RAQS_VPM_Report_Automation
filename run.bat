@echo off
setlocal
cd /d "%~dp0"
set "PATH=%~dp0node;%PATH%"

echo ===== START =====
echo Current folder: %cd%
echo.

set "NODE=%~dp0node\node.exe"
set "NPM=%~dp0node\npm.cmd"
set "NPX=%~dp0node\npx.cmd"

echo Node path: %NODE%
echo NPM  path: %NPM%
echo NPX  path: %NPX%
echo.

if not exist "%NODE%" (
  echo ERROR: node.exe not found at: %NODE%
  goto :done
)

echo === Node version ===
"%NODE%" -v
echo.

echo === Installing packages (npm install) ===
call "%NPM%" install
echo npm exit code: %errorlevel%
if not "%errorlevel%"=="0" goto :done
echo.

echo === Installing Playwright Chromium ===
call "%NPX%" playwright install chromium
echo playwright exit code: %errorlevel%
if not "%errorlevel%"=="0" goto :done
echo.

echo === Running script (go-suborg.js) ===
"%NODE%" go-suborg.js
echo script exit code: %errorlevel%
echo.

:done
echo ===== END =====
pause
