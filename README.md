# 夸夸瓶 · 家庭每日互夸记录

三个玻璃许愿瓶（爸爸 / 宝宝 / 妈妈），一张夸夸纸条投进去就变成一颗五彩爱心。系统自动记录投的人、收的人、内容、时间与累计条数，自动算出每人收到/发出多少张、连续多少天、本月冠军。满 30 颗爱心瓶子发金光。无账号、无登录、无提醒、无提示文案。

技术上是一个零依赖的单页前端 + Node 22 内置 SQLite 的小后端，可直接部署在一台海外服务器上。

```
浏览器 / 手机 / 微信收藏 ──HTTPS──> Nginx :443
                                    ├── /           静态 index.html
                                    └── /api/       反代 127.0.0.1:3000 (systemd: kuakua)
                                                        └── /var/lib/kuakua/kuakua.sqlite (WAL)
                                    cron 每天 03:10 ──> /var/backups/kuakua/day-*.sqlite / .json / .sha256
```

---

## 一、在服务器上直接部署

**前提（必须在服务器之外先完成）**

| 项 | 要求 |
|---|---|
| 系统 | Ubuntu 22.04 / 24.04（systemd + apt） |
| 权限 | 能 `sudo` 的账号 |
| 域名 | 一条 A 记录指向服务器公网 IP，且已生效（`dig +short 你的域名` 应返回该 IP） |
| 安全组 | 云厂商控制台放行 TCP 80 / 443（以及 SSH 端口） |
| DNS/证书 | 80 端口能从公网访问，否则 Let's Encrypt 签发会失败 |

> 海外服务器不需要 ICP 备案。但如果以后要把链接塞进**微信小程序的 webview 业务域名**，微信侧仍要求备案域名；家庭自用直接把链接收藏到微信/手机主屏幕即可，不受影响。

**三条命令**（把 `OWNER` 换成仓库所属 GitHub 用户名，`kuakua.example.com` 换成你的真实域名）：

```bash
git clone https://github.com/OWNER/kuakua-bottle.git /opt/kuakua-src
cd /opt/kuakua-src
DOMAIN=kuakua.example.com sudo -E bash deploy.sh
```

只有这两处需要替换；脚本本身是可直接执行的一键脚本，不需要先手工造 `server.js`、装依赖或写配置。结尾会打印：

```
完成。家庭入口： https://kuakua.example.com/?t=<64位随机 token>
```

**这条链接就是全家的入口**，手机浏览器、微信收藏、电脑浏览器打开即可；第一次打开会把 token 存进 `localStorage`，后续直接访问根域名也能用。token 即凭证，不要发到公开群或提交到仓库。

可选环境变量：`EMAIL=you@example.com`（Let's Encrypt 到期通知邮箱，默认 `admin@$DOMAIN`）。

### deploy.sh 内部做了什么

| 步骤 | 动作 | 为什么 |
|---|---|---|
| ⓪ | `timedatectl set-timezone Asia/Shanghai` | 海外机器默认 UTC，统计口径必须按北京时间 |
| ① | 装 nginx / certbot / sqlite3 / ufw / Node 22 | Node 22 才自带 `node:sqlite`，无 npm 依赖 |
| ② | 建 `kuakua` 系统用户、`/opt/kuakua`、`/var/lib/kuakua` | 服务以非 root 运行，数据目录独立 |
| ③ | 生成 `/etc/kuakua/family_token`（已存在则保留） | 重复部署不会让旧链接失效 |
| ④ | `server.js --init` 建表 | `CREATE TABLE IF NOT EXISTS`，不覆盖已有数据 |
| ⑤ | 装并启动 `kuakua.service` | `Restart=always` + `TZ=Asia/Shanghai` |
| ⑥ | 先挂**仅 80** 的站点，移除 Nginx 默认站点 | ACME webroot 验证需要一个干净可用的 80 |
| ⑦ | 从 `ss -tlnp` 读**实际 SSH 端口**放行，再启 ufw | 改过 SSH 端口也不会把自己锁在外面 |
| ⑧ | `certbot certonly --webroot` 签证书 + 续期 hook + `certbot.timer` | 不让 certbot 改写 Nginx 配置，行为可预测 |
| ⑨ | 挂完整 443 站点、`nginx -t`、reload | 此时证书已存在，`nginx -t` 才不会因缺证书失败 |
| ⑩ | cron 每日备份 | SQLite 快照 + JSON + sha256，保留 30 天 |
| ⑪ | curl 自检并打印入口链接 | 首页 200、无 token API 401、带 token stats 200 |

脚本是**幂等**的：重复执行等价于更新代码 + 重载服务，不动 token、不动数据库、不重复签证书。

### 更新前端或后端

```bash
cd /opt/kuakua-src && sudo git pull
DOMAIN=kuakua.example.com sudo -E bash deploy.sh
```

---

## 二、数据与备份

- 主库：`/var/lib/kuakua/kuakua.sqlite`（WAL 模式，`busy_timeout=5000`）
- 每日 03:10（北京时间）由 `/opt/kuakua/backup.sh` 生成：
  `day-YYYY-MM-DD.sqlite`（SQLite 在线一致性快照）、`day-YYYY-MM-DD.json`（全量导出）、`day-YYYY-MM-DD.sha256`
- 保留 30 天；日志在 `/var/log/kuakua-backup.log`
- 恢复：先用 `/api/restore` 的 dry-run 校验 checksum 与条数，再正式导入（接口见下）
- **强烈建议加异地冷备**：在 `backup.sh` 里取消 `rclone copy` 那行注释，把 JSON 同步到同地域对象存储或另一台机器。单台机器被删库/被回收时，本地备份一起没。

### API（全部要求请求头 `X-Family-Token`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/notes` | 未删除的纸条 + stats，支持 `since` / `limit` |
| POST | `/api/notes` | 投递；`clientId` 为幂等键，重复提交返回同一条 |
| PATCH | `/api/notes/:id` | 改内容 / 投的人 / 瓶 / 分类，写审计日志 |
| DELETE | `/api/notes/:id` | 软删除（墓碑），计数回滚 |
| GET | `/api/stats` | 收到/发出、连续天数、本月冠军、分类与日期计数 |
| GET | `/api/backup` | 全量快照 + checksum |
| POST | `/api/restore` | 支持 dry-run，按 `clientId` 去重导入 |

无 token 一律 401，静态首页不受 token 保护。

---

## 三、几个容易踩的坑

**时区**：海外机器默认 UTC。若用 `new Date()` 直接算 `dayKey`，北京时间早上 8 点前的记录会落到前一天，连续天数和本月冠军全错。本项目做了三层固定：系统时区、systemd `Environment=TZ=Asia/Shanghai`、Node 里 `localOf(ms)` 显式 `ms + 8*3600*1000` 后取 UTC 字段并写 `+08:00`。即使系统时区被改坏，数据层仍然正确。

**公开仓库 ≠ 公开数据**：仓库里只有代码和带 `__DOMAIN__` 占位符的配置。真实域名、家庭 token、数据库、备份都只在服务器上，且已被 `.gitignore` 排除。任何人 clone 仓库都拿不到你家记录。

**证书签发失败**：先看 `dig +short $DOMAIN` 是否指向本机、云厂商安全组与 ufw 是否放行 80、Nginx 默认站点是否已被移除。修好后重跑 `deploy.sh`，它会跳过已有 token 与数据库，只重试证书。

**502 / API 不通**：`systemctl status kuakua`、`journalctl -u kuakua -n 50`、`curl -H "X-Family-Token: $(cat /etc/kuakua/family_token)" http://127.0.0.1:3000/api/stats`。

**服务管理**：`systemctl restart kuakua` / `systemctl reload nginx` / `ufw status`。

---

## 四、文件清单

| 文件 | 作用 |
|---|---|
| `index.html` | 单文件前端：许愿瓶、五彩爱心、投瓶动画、Web Audio 特效音、金光、计数、记录列表编辑 |
| `server.js` | Node 22 + `node:sqlite` 零依赖 API，含幂等写入、事务计数、软删除、审计、备份/恢复 |
| `deploy.sh` | 一键部署入口 |
| `kuakua-http.conf` | 阶段 A：仅 80，ACME 验证 |
| `kuakua.conf` | 阶段 B：443 HTTPS + `/api/` 反代 |
| `kuakua.service` | systemd unit |
| `backup.sh` | 每日冷备 |
| `.gitignore` | 排除数据库、token、证书、日志 |

页面与交互的完整设计方案（含数据结构、备份恢复策略、无账号共享空间与隐私、统计口径）见源设计文档 `家庭夸优点宝库_设计方案.html`，本仓库只保留可直接部署的代码。
