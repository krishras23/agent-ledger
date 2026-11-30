# Terminal demo against the SIMULATED Notion Agent API in demo/server.ts.
# Re-record: npm run build && vhs demo/demo.tape
Output media/demo.gif
Output media/demo.mp4
Set Shell zsh
Set FontSize 15
Set Width 1400
Set Height 860
Set Padding 24
Set Theme "Catppuccin Mocha"
Set TypingSpeed 35ms

Hide
Type "setopt interactivecomments && cd ~/GitHub/agent-ledger && (npx tsx demo/server.ts >/dev/null 2>&1 &) && sleep 2 && export NOTION_TOKEN=demo NOTION_API_BASE=http://localhost:4545 && alias agent-ledger='node dist/cli.js' && clear" Enter
Sleep 3s
Show

Type "# agent-ledger: what are my Notion Custom Agents costing, and why?" Enter
Type "# (demo workspace: simulated Notion Agent API, not real data)" Enter
Sleep 1.5s
Type "agent-ledger report" Enter
Sleep 7s

Type "clear" Enter
Type "# rolling 24h budget of 100 credits per agent; disable on breach" Enter
Type "cat demo/rules.json" Enter
Sleep 2s
Type "agent-ledger guard --rules demo/rules.json --enforce" Enter
Sleep 7s

Type "clear" Enter
Type "# the runaway agent is now off (PATCH /v1/agents/{id} status=disabled)" Enter
Type "FORCE_COLOR=1 agent-ledger report | head -9" Enter
Sleep 6s

Hide
Type "pkill -f demo/server.ts" Enter
