@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem ============ 可选配置：启用 AI 成分解读 ============
rem 如需让大模型生成“成分画像”，去掉下面三行前面的 rem 并填入你的密钥（兼容 OpenAI 格式接口）
rem set "LLM_API_KEY=sk-你的密钥"
rem set "LLM_BASE_URL=https://api.openai.com/v1"
rem set "LLM_MODEL=gpt-4o-mini"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本：
  echo         https://nodejs.org/
  echo.
  pause
  exit /b 1
)

rem 以独立应用窗口形式启动（无浏览器标签栏 / 地址栏 / 控制台窗口）；关闭应用窗口即自动停止服务
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath 'node' -ArgumentList 'desktop.js' -WorkingDirectory (Get-Location).Path -WindowStyle Hidden"
exit /b 0
