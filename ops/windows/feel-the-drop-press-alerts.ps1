$ErrorActionPreference = 'Stop'
$incidentDirectory = Join-Path $PSScriptRoot '..\..\logs\press-alerts'
if (-not (Test-Path -LiteralPath $incidentDirectory -PathType Container)) { exit 0 }

$lock = New-Object Threading.Mutex($false, 'Local\FeelTheDropPressAlertWatcher')
if (-not $lock.WaitOne(0)) { $lock.Dispose(); exit 0 }
try {
    $notifiedFile = Join-Path $incidentDirectory 'windows-notified.log'
    $seen = @{}
    if (Test-Path -LiteralPath $notifiedFile) {
        Get-Content -LiteralPath $notifiedFile | ForEach-Object {
            $parts = $_ -split ' ', 5
            if ($parts.Length -eq 5 -and $parts[4] -eq 'layout=2') { $seen[$parts[1]] = $true }
        }
    }
    $pending = @(
        Get-ChildItem -LiteralPath $incidentDirectory -File -Filter '*.json' |
        Sort-Object CreationTimeUtc | Where-Object { $_.BaseName -match '^[a-f0-9]{64}$' -and -not $seen.ContainsKey($_.BaseName) } |
        ForEach-Object {
            try { $item = Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json } catch { return }
            if ($item.kind -in 'telegram-unknown', 'telegram-rejected' -and $item.messageId -match '^[a-zA-Z0-9_-]+$' -and
                $item.articleId -match '^[a-f0-9-]{36}$' -and $item.recipient -is [ValueType]) {
                [pscustomobject]@{ Key = $_.BaseName; Item = $item }
            }
        } | Select-Object -First 5
    )
    if ($pending.Count -eq 0) { exit 0 }
    $lines = foreach ($entry in $pending) {
        $item = $entry.Item
        $title = if ($item.articleTitle) { [string]$item.articleTitle } else { '보도자료 기사 초안' }
        $status = if ($item.kind -eq 'telegram-unknown') {
            "결과 불명 · 자동 재전송 보류`nTelegram이 복구되면 Bot 개인 채팅에서 이 검토 카드를 찾아보세요. 도착 여부를 확인한 뒤에만 수신 또는 미수신을 기록하세요."
        } else {
            "전송 거절 · 다음 예약에서 자동 재시도`nTelegram Bot 연결을 확인하고 다음 실행을 기다리세요. 초안은 관리자 기사 목록에서 볼 수 있습니다."
        }
        "$title`n$status`n메일 $($item.messageId) · 수신자 $($item.recipient)"
    }
    $body = ($lines -join "`n`n") + "`n`n초안과 PR/READY는 유지됩니다. 복구 절차는 ops/PRESS_RELEASE.md에서 확인하세요."
    $shell = New-Object -ComObject WScript.Shell
    $result = $shell.Popup($body, 25, 'FEEL THE DROP · 보도자료 Telegram 장애', 48)
    $session = (Get-Process -Id $PID).SessionId
    foreach ($entry in $pending) {
        Add-Content -LiteralPath $notifiedFile -Value "$([DateTimeOffset]::Now.ToString('o')) $($entry.Key) session=$session popup=$result layout=2" -Encoding UTF8
    }
} finally {
    $lock.ReleaseMutex()
    $lock.Dispose()
}
