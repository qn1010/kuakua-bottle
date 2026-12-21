#!/usr/bin/env bash
# 每日冷备：SQLite 一致性快照 + JSON 全量导出 + checksum，保留 30 天
set -euo pipefail
D=/var/backups/kuakua
DAY=$(TZ=Asia/Shanghai date +%F)
TOKEN=$(cat /etc/kuakua/family_token)

mkdir -p "$D"
sqlite3 /var/lib/kuakua/kuakua.sqlite ".backup '$D/day-$DAY.sqlite'"
curl -fsS -H "X-Family-Token: $TOKEN" http://127.0.0.1:3000/api/backup > "$D/day-$DAY.json"
sha256sum "$D/day-$DAY.json" > "$D/day-$DAY.sha256"
find "$D" -name 'day-*' -mtime +30 -delete
# 可选异地冷备（同地域对象存储 / 另一台机器），按需取消注释：
# rclone copy "$D/day-$DAY.json" remote:kuakua-backup/
echo "$DAY ok $(wc -c < "$D/day-$DAY.json") bytes"
