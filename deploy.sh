#!/usr/bin/env bash
# 夸夸瓶 · 海外服务器一键部署（幂等，可重复运行用于更新）
# 用法：在 clone 下来的仓库根目录执行
#   DOMAIN=kuakua.example.com sudo -E bash deploy.sh
# 可选：EMAIL=you@example.com（Let's Encrypt 通知邮箱，默认 admin@$DOMAIN）
# 前提：域名 A 记录已指向本机公网 IP；云厂商安全组已放行 80/443。
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
: "${DOMAIN:?请设置 DOMAIN，例如 DOMAIN=kuakua.example.com}"
EMAIL="${EMAIL:-admin@$DOMAIN}"
for f in server.js index.html kuakua.conf kuakua-http.conf kuakua.service backup.sh; do
  [ -f "$HERE/$f" ] || { echo "缺少文件 $HERE/$f"; exit 1; }
done
[ "$(id -u)" -eq 0 ] || { echo "需要 root（用 sudo -E）"; exit 1; }
command -v systemctl >/dev/null || { echo "需要 systemd（Ubuntu 22.04/24.04）"; exit 1; }

echo "==> ⓪ 时区（dayKey / 连续天数 / 月报依赖 +08:00）"
timedatectl set-timezone Asia/Shanghai
date +"%Y-%m-%d %z"

echo "==> ① 运行时"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y nginx certbot python3-certbot-nginx sqlite3 ufw ca-certificates curl openssl
if ! command -v node >/dev/null || [ "$(node -p 'parseInt(process.versions.node)')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
NODE_BIN=$(command -v node)
case "$NODE_BIN" in /*) ;; *) echo "无法定位 node 可执行文件"; exit 1;; esac
node -v
echo "    node 路径：$NODE_BIN"

echo "==> ② 用户与目录"
id -u kuakua >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin kuakua
mkdir -p /opt/kuakua/web /var/lib/kuakua /var/backups/kuakua /etc/kuakua /var/www/html
cp "$HERE/server.js" /opt/kuakua/server.js
cp "$HERE/index.html" /opt/kuakua/web/index.html
cp "$HERE/backup.sh" /opt/kuakua/backup.sh
[ -f "$HERE/diagnose.sh" ] && cp "$HERE/diagnose.sh" /opt/kuakua/diagnose.sh
chmod +x /opt/kuakua/backup.sh
[ -f /opt/kuakua/diagnose.sh ] && chmod +x /opt/kuakua/diagnose.sh
chown -R kuakua:kuakua /var/lib/kuakua /var/backups/kuakua

echo "==> ③ 家庭 token（已存在则保留，避免旧链接失效）"
if [ ! -s /etc/kuakua/family_token ]; then
  openssl rand -hex 32 > /etc/kuakua/family_token
fi
# API 服务以 kuakua 用户运行，必须能读到 token；root 组可读，其它用户不可读
chown root:kuakua /etc/kuakua/family_token
chmod 640 /etc/kuakua/family_token

echo "==> ④ 初始化数据库（不覆盖已有数据）"
runuser -u kuakua -- env TZ=Asia/Shanghai "$NODE_BIN" --experimental-sqlite /opt/kuakua/server.js --init

echo "==> ⑤ systemd"
sed "s|/usr/bin/node|$NODE_BIN|" "$HERE/kuakua.service" > /etc/systemd/system/kuakua.service
systemctl daemon-reload
systemctl enable kuakua
# 关键：重新部署必须 restart，enable --now 不会重启已在运行的旧进程，后端会一直是旧代码
systemctl restart kuakua
sleep 1
if ! systemctl is-active --quiet kuakua; then
  echo "kuakua 启动失败："
  journalctl -u kuakua -n 30 --no-pager || true
  exit 1
fi
systemctl is-active kuakua

echo "==> ⑥ Nginx 阶段 A：仅 80，供 ACME 验证"
rm -f /etc/nginx/sites-enabled/default
sed "s/__DOMAIN__/$DOMAIN/g" "$HERE/kuakua-http.conf" > /etc/nginx/sites-available/kuakua
ln -sf /etc/nginx/sites-available/kuakua /etc/nginx/sites-enabled/kuakua
nginx -t
systemctl enable --now nginx
systemctl reload nginx

echo "==> ⑦ 防火墙：先按实际 SSH 端口放行，再启用（防止把自己锁在外面）"
SSH_PORT=$(ss -tlnp 2>/dev/null | awk '/sshd/ {n=split($4,a,":"); print a[n]; exit}')
SSH_PORT=${SSH_PORT:-22}
echo "    SSH 端口：$SSH_PORT"
ufw allow "${SSH_PORT}/tcp"
ufw allow 80,443/tcp
ufw --force enable
ufw status

echo "==> ⑧ HTTPS 证书（海外服务器无需 ICP 备案）"
if [ ! -f "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" ]; then
  certbot certonly --webroot -w /var/www/html -d "$DOMAIN" \
    --non-interactive --agree-tos --no-eff-email -m "$EMAIL" || {
      echo "证书签发失败：确认 DNS 已解析到本机且 80/443 可达"; exit 1;
    }
else
  echo "    证书已存在，跳过签发"
fi
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh <<'HOOK'
#!/bin/sh
systemctl reload nginx
HOOK
chmod +x /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
systemctl enable --now certbot.timer 2>/dev/null || true
certbot renew --dry-run

echo "==> ⑨ Nginx 阶段 B：完整站点（443 + 80 跳转）"
sed "s/__DOMAIN__/$DOMAIN/g" "$HERE/kuakua.conf" > /etc/nginx/sites-available/kuakua
nginx -t
systemctl reload nginx

echo "==> ⑩ 每日备份"
cat > /etc/cron.d/kuakua-backup <<'CRON'
10 3 * * * root /opt/kuakua/backup.sh >> /var/log/kuakua-backup.log 2>&1
CRON

echo "==> ⑪ 验证"
TOKEN=$(cat /etc/kuakua/family_token)
# 关键：API 以 kuakua 用户运行，必须能读到 token，否则所有 API 都会 401
if ! runuser -u kuakua -- test -r /etc/kuakua/family_token; then
  echo "错误：kuakua 用户读不到 /etc/kuakua/family_token，API 会全部返回 401"; exit 1;
fi
curl -s -o /dev/null -w "首页 HTTP %{http_code}\n" "https://$DOMAIN/"
curl -s -o /dev/null -w "无 token API HTTP %{http_code}（应为 401）\n" "https://$DOMAIN/api/notes"
curl -s -o /dev/null -w "带 token POST 空内容 HTTP %{http_code}（应为 400，验证写入链路可达且不产生数据）\n" \
  -X POST -H "X-Family-Token: $TOKEN" -H 'Content-Type: application/json' -d '{}' "https://$DOMAIN/api/notes"
echo -n "带 token /api/stats："
curl -fsS -H "X-Family-Token: $TOKEN" "https://$DOMAIN/api/stats"; echo
echo
echo "完成。家庭入口： https://$DOMAIN/?t=$TOKEN"
echo "把这条链接放进家庭群收藏、手机添加到主屏幕即可（无账号、无小程序、无通知权限）。"
