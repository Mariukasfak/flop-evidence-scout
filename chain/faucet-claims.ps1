# Hourly FLOP Testnet faucet claims for our two agents (mini PC task FLOP-faucet-claims).
# Both agents run side by side, each trying its open claim about once a minute for up to
# 50 POSTs (about 52 min, so the next hourly start is never skipped), so the hourly task covers most of every hour (2026-12-02: the queue was full all day
# and one-after-the-other runs covered each wallet 40 minutes of every 120). The agent funded
# longest ago starts first (claim-order.mjs): the faucet pays one grant per IP per 24 h. A wallet
# in its 24 h rest or cooldown exits at once; nonces follow llms.txt (testnet-agent-claim.mjs).
# User consent 2026-11-23: one official faucet request per agent (Scout, Scribe) per day.
Set-Location C:/FlopChain
$env:FLOP_DATA_DIR = 'C:/TriAgent'
$log = 'C:/FlopChain/faucet-claims.log'
$order = @("$(node claim-order.mjs)".Trim() -split '\s+' | Where-Object { $_ -in @('scout', 'scribe') })
if ($order.Count -ne 2) { $order = @('scribe', 'scout') }
"=== $(Get-Date -Format o) order $($order -join ', '), side by side" | Out-File -Append -Encoding utf8 $log
$runs = @()
foreach ($a in $order) {
  $out = "C:/FlopChain/claim-$a.out"; $err = "C:/FlopChain/claim-$a.err"
  Remove-Item $out, $err -ErrorAction SilentlyContinue
  $runs += [pscustomobject]@{ agent = $a; started = (Get-Date -Format o); out = $out; err = $err
    proc = Start-Process -FilePath node -ArgumentList 'testnet-agent-claim.mjs', '--agent', $a, '--max-posts', '50' -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err }
  Start-Sleep -Seconds 20
}
foreach ($r in $runs) {
  if (-not $r.proc.WaitForExit(80 * 60 * 1000)) { $r.proc.Kill(); "killed after 80 min" | Out-File -Append -Encoding utf8 $r.err }
  "=== $($r.started) $($r.agent)" | Out-File -Append -Encoding utf8 $log
  Get-Content $r.out, $r.err -ErrorAction SilentlyContinue | Out-File -Append -Encoding utf8 $log
}
