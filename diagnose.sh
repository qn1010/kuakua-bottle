#!/usr/bin/env bash
# 夸夸瓶 · 一键诊断（在服务器上以 root 执行：sudo bash diagnose.sh）
# 只读检查，不修改任何数据；把完整输出贴给助手即可定位问题。
set -u
echo "========== 夸夸瓶诊断 $(date '+%F %T %z') =========="

echo "--- 1. 系统与服务 ---"
cat /etc/os-release | grep -E '^(PRETTY_NAME|VERSION_ID)=' || true
echo "timezone: $(date +%Z) $(date +%z)"
systemctl is-active kuakua 2>&1 || true
systemctl is-enabled kuakua 2>&1 || true
echo "node: $(node -v 2>&1 || echo MISSING)"

echo "--- 2. 文件与权限 ---"
for f in /etc/kuakua/family_token /opt/kuakua/server.js /opt/kuakua/web/index.html /opt/kuakua/backup.sh /var/lib/kuakua/kuakua.sqlite /etc/systemd/system/kuakua.service /etc/nginx/sites-enabled/kuakua; do
  if [ -e "$f" ]; then echo "OK   $(stat -c '%U:%G %a %sB' "$f") $f"; else echo "MISS $f"; fi
done

echo "--- 3. token 可读性（关键） ---"
if [ -f /etc/kuakua/family_token ]; then
  echo "root 可读: $(test -r /etc/kuakua/family_token && echo YES || echo NO)"
  echo "kuakua 可读: $(runuser -u kuakua -- test -r /etc/kuakua/family_token 2>/dev/null && echo YES || echo NO)"
  echo "token 长度: $(wc -c < /etc/kuakua/family_token)"
else
  echo "token 文件不存在"
fi
echo "service 环境变量（KUAKUA_*）:"
grep -E 'KUAKUA_|User=|Environment=TZ' /etc/systemd/system/kuakua.service 2>/dev/null || true

echo "--- 4. 后端 API 直连（127.0.0.1:3000） ---"
TOKEN=$(cat /etc/kuakua/family_token 2>/dev/null || true)
echo -n "无 token /api/notes: "
curl -s -o /dev/null -w "HTTP %{http_code}\n" http://127.0.0.1:3000/api/notes || echo "CURL_FAIL"
echo -n "带 token /api/stats: "
curl -s -H "X-Family-Token: $TOKEN" http://127.0.0.1:3000/api/stats | head -c 400; echo
echo -n "带 token /api/notes: "
curl -s -H "X-Family-Token: $TOKEN" http://127.0.0.1:3000/api/notes | head -c 400; echo

echo "--- 5. 数据库内容 ---"
if command -v sqlite3 >/dev/null && [ -f /var/lib/kuakua/kuakua.sqlite ]; then
  sqlite3 /var/lib/kuakua/kuakua.sqlite "SELECT 'notes_total=',COUNT(*) FROM notes; SELECT 'seq=',value FROM counters WHERE dim='seq' AND key='total';" 2>&1 || true
  sqlite3 /var/lib/kuakua/kuakua.sqlite "SELECT id,from_id,to_id,substr(content,1,30),day_key FROM notes ORDER BY created_at DESC LIMIT 5;" 2>&1 || true
else
  echo "sqlite3 或数据库文件缺失"
fi

echo "--- 6. Nginx 反代 ---"
nginx -t 2>&1 || true
grep -nE 'server_name|listen|proxy_pass|root ' /etc/nginx/sites-enabled/kuakua 2>/dev/null || true
echo -n "本机 HTTPS /api/notes: "
curl -s -o /dev/null -w "HTTP %{http_code}\n" https://127.0.0.1/api/notes -k || echo "CURL_FAIL"
echo -n "本机 HTTPS 首页: "
curl -s -o /dev/null -w "HTTP %{http_code}\n" https://127.0.0.1/ -k || echo "CURL_FAIL"
echo "前端版本标记（应含 cid 与 chown root:kuakua 无）:"
grep -c 'function cid()' /opt/kuakua/web/index.html 2>/dev/null || echo "0"
grep -c 'crypto.randomUUID' /opt/kuakua/web/index.html 2>/dev/null || echo "0"

echo "--- 7. 服务日志（最近 25 行） ---"
journalctl -u kuakua -n 25 --no-pager 2>&1 || true
echo "========== 诊断结束 =========="
