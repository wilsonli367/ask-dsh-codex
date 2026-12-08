@echo off
setlocal
set "NODE_BIN="
for /f "delims=" %%i in ('where node 2^>nul') do (
  set "NODE_BIN=%%i"
  goto :found_node
)
if exist "%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\bin\node.cmd" (
  call "%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\bin\node.cmd" "%~dp0ask-workbuddy.mjs" %*
  exit /b %errorlevel%
)
echo 没找到 node 运行时 >&2
exit /b 1
:found_node
"%NODE_BIN%" "%~dp0ask-workbuddy.mjs" %*
exit /b %errorlevel%
