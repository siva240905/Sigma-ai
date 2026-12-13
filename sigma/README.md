# SIGMA — Jarvis-Style Personal AI Assistant

Sigma is a local Windows AI assistant HUD built with Node.js (zero external dependencies), live Windows system telemetry, voice input/output, app/command control, persistent notes & tasks, and optional Gemini AI reasoning.

## Quick Start

1. Double-click `start-sigma.bat` (or run `node server.js` in this folder).
2. Open `http://127.0.0.1:4242` in Chrome or Microsoft Edge (recommended for microphone voice recognition).

## Launch Automatically on Windows Startup

- Double-click `install-startup.bat` to register **Sigma** in your Windows Startup folder (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SigmaAssistant.lnk`).
- Whenever you open/sign into Windows, Sigma starts silently in the background and opens your HUD.
- To disable auto-start later, run `uninstall-startup.bat`.

## Voice & Text Commands

- **Diagnostics & Briefings**: `"briefing"`, `"system status"`, `"cpu"`, `"battery"`
- **Launch Windows Apps**: `"open notepad"`, `"open calculator"`, `"open vscode"`, `"open task manager"`, `"open explorer"`, `"open chrome"`, `"open settings"`
- **Web Search**: `"search <topic>"`, `"youtube <query>"`, `"open github"`
- **Notes & Tasks**: `"note <text>"`, `"add task <text>"`, `"list tasks"`, `"list notes"`
- **Direct PowerShell**: `"/cmd Get-Date"` or use the Direct PowerShell panel
- **Lock PC**: `"lock pc"`
- **Full AI Conversation (Optional)**: Click **SETTINGS** in the top bar and paste a Gemini API key to enable open-ended reasoning alongside local system control.
