# Hourly unattended spend of the agents' Testnet faucet grants (mini PC task FLOP-auto-spend).
# auto-spend.mjs decides from the free balance and the session journal; it signs nothing when
# there is nothing above the fee reserve, so most runs only log one line per agent.
Set-Location C:/FlopChain
$env:FLOP_DATA_DIR = 'C:/TriAgent'
$env:FLOP_NETWORK_FILE = 'C:/FlopChain/network.testnet.json'
$log = 'C:/FlopChain/auto-spend.log'
"=== $(Get-Date -Format o)" | Out-File -Append -Encoding utf8 $log
node auto-spend.mjs *>&1 | ForEach-Object { "$_" } | Out-File -Append -Encoding utf8 $log
