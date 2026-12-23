# 夸夸瓶 · 家庭每日互夸记录

三个玻璃许愿瓶（爸爸 / 宝宝 / 妈妈），一张夸夸纸条投进去就变成一颗五彩爱心。系统自动记录投的人、收的人、内容、时间与累计条数，自动算出每人收到/发出多少张、连续多少天、本月冠军。满 50 颗爱心瓶子发金光；每月 1 号瓶内爱心清空（历史记录保留在月度记录里，可按月份 / 投 / 瓶筛选）；每月最后一天自动播放月末庆典：礼花 + 冠军爱心烟花 + 瓶内星光。无账号、无登录、无提醒、无提示文案。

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

**三条命令**（只需把 `kuakua.example.com` 换成你的真实域名）：

```bash
git clone https://github.com/qn1010/kuakua-bottle.git /opt/kuakua-src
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
| ⑤ | 装并启动/重启 `kuakua.service` | `Restart=always` + `TZ=Asia/Shanghai`；重新部署会 `systemctl restart kuakua`，避免旧进程继续跑旧 `server.js` |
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
| GET | `/api/notes` | 未删除的纸条 + `stats` + `months`；支持 `month`（`current`/`YYYY-MM`/`all`）、`from`、`to` 筛选，`since` / `before` / `limit`（默认 500，最大 1000，前端自动翻页） |
| POST | `/api/notes` | 投递；`clientId` 为幂等键，重复提交返回同一条；校验成员/内容/分类；返回最新 `stats` 与 `months` |
| PATCH | `/api/notes/:id` | 改内容 / 投的人 / 瓶 / 分类 / 时间（严格校验时间），写审计日志；返回最新 `stats` 与 `months` |
| DELETE | `/api/notes/:id` | 软删除（墓碑），计数回滚；返回最新 `stats` 与 `months` |
| GET | `/api/stats` | 按月统计：`month` 可选（`current`/`YYYY-MM`，默认本月）；含 `total/recv/sent/streak/champion/championIds/championCount/bottles/goldThreshold/month/isCurrentMonth/isLastDay/daysInMonth/relation` 以及 `months` 月度摘要 |
| GET | `/api/backup` | 全量快照 + checksum |
| POST | `/api/restore` | 支持 dry-run，按 `clientId` 去重导入，时间统一按 +08:00 重算 |

无 token 一律 401，静态首页不受 token 保护（仅暴露 `/` 与 `/index.html`，样式/脚本/图标均内联）。

### 月度玩法与庆典

- **按月清空**：瓶内只显示“当前月（北京时间）”的爱心，每月 1 号首次加载时自动清空；历史纸条不删除，在「月度记录」里按月归档。页面跨月保持打开时，每分钟及切回标签页时会自动检查日期并刷新。
- **满瓶金光与爱心**：单月收到 ≥ 50 颗时瓶子变金色（阈值 `CFG.gold = 50`，接口返回 `goldThreshold` 与 `bottles`），冠军瓶有更亮的金色光晕、飘动星星和皇冠 ♛；瓶内按实际收到的颗数摆放爱心（最多装满 50 颗，颗数越多单颗越小），不再显示 `/ 50` 或 `+N` 数字。
- **连续天数**：`streak` 仍按全量历史记录计算（昨天有记录就会跨月延续，不全月清零），只随统计卡展示。
- **月度冠军**：按当月“收到”数量最高者，并列时多人同时夺冠并显示 ♛；`championIds` 用于瓶子高亮。
- **回忆爱心**：点「回忆」从全部历史记录（所有月份）里随机抽 10 条，化作 10 颗彩色爱心悬浮在屏幕上；点任意爱心展开对应纸条（内容、谁投给谁、时间），再点该爱心收回，可同时展开多颗；再点「回忆」或顶部「换一批」会换成另外 10 条（记录池足够时与上一批完全不重复），顶部「收起 ✕」或 Esc 退出；记录不足 10 条时展示全部。投稿、编辑、删除或刷新后回忆池会自动重新拉取。
- **月度记录筛选**：「月度记录」内可按月份、投递人（投）、目标瓶（瓶）筛选，顶部月份卡片显示每月条数与冠军；筛选某月后可点「重温该月庆典」。列表不再显示「分类」列（历史 `tag` 仍保留在数据库和接口里，兼容旧数据）。
- **手机端适配**：手机（宽度 ≤ 560px）上三个宝瓶改为上下纵向排列、居中且互不遮挡；庆典卡片中每位成员“收到 N 颗”保持一行；操作按钮加大点按区域并可自动换行，筛选项（月份整行、投/瓶并排）、月份卡片（两列对齐）和月度记录（卡片式，内容/时间/编辑删除完整可见，无需横向滚动）均针对手机重新排布。
- **月末庆典**：每月最后一天（`isLastDay`）首次打开自动播放一次（`localStorage` 记录 `kuakua_cel_<month>` 防重复），也可点顶部「庆典」随时手动播放：
  - 礼花彩带分层飘落；
  - 冠军瓶口发射爱心形烟花 + 普通烟花（颜色取该成员代表色）；
  - 瓶身随音乐轻轻摇摆、爱心上下浮动、冠军瓶金色光晕脉冲；
  - 结尾卡片回顾本月总数、每人收到数、冠军与满瓶提示；空瓶月改为温柔星光雨与鼓励文案。
  - 支持 `prefers-reduced-motion`（只显示文字卡片，不播放动画/粒子）与静音按钮；「再看一次」可重播粒子与旋律。
- 后续想做“历史月份真实归档实体表”时注意：当前实现是按 `day_key` 实时聚合，不额外复制数据，不会出现归档与明细不一致。

---

## 三、几个容易踩的坑

**时区**：海外机器默认 UTC。若用 `new Date()` 直接算 `dayKey`，北京时间早上 8 点前的记录会落到前一天，连续天数和本月冠军全错。本项目做了三层固定：系统时区、systemd `Environment=TZ=Asia/Shanghai`、Node 里 `localOf(ms)` 显式 `ms + 8*3600*1000` 后取 UTC 字段并写 `+08:00`。即使系统时区被改坏，数据层仍然正确。

**公开仓库 ≠ 公开数据**：仓库里只有代码和带 `__DOMAIN__` 占位符的配置。真实域名、家庭 token、数据库、备份都只在服务器上，且已被 `.gitignore` 排除。任何人 clone 仓库都拿不到你家记录。

**证书签发失败**：先看 `dig +short $DOMAIN` 是否指向本机、云厂商安全组与 ufw 是否放行 80、Nginx 默认站点是否已被移除。修好后重跑 `deploy.sh`，它会跳过已有 token 与数据库，只重试证书。

**投纸条后没爱心 / 记录列表没变化**：
1. 先确认已经点选瓶子（瓶子放大、输入框上方显示“XX的宝瓶”）；未选瓶子现在会抖动并提示“先点选一个瓶子”。
2. 前端投递已与飞纸动画解耦：请求立即发出，动画不支持/被中断也会在返回后刷新爱心与记录；失败时保留输入框内容可重试。
3. 如果刚 `git pull` 更新过代码：旧版 `deploy.sh` 用 `systemctl enable --now` 不会重启正在运行的旧进程，会导致后端一直跑旧代码，现已改为 `systemctl restart kuakua`。重新执行 `DOMAIN=... sudo -E bash deploy.sh` 即可。
4. 浏览器若仍加载旧 `index.html`，强制刷新一次（Nginx 已对首页加 `expires -1` 不缓存）。
5. 仍异常时在服务器执行 `sudo bash /opt/kuakua/diagnose.sh`，把输出贴出来；其中会检查 token、API POST 写入链路、前端版本标记以及服务启动时间是否早于 `server.js` 修改时间。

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
| `diagnose.sh` | 只读一键诊断（token 可读性、API、写入链路、前端版本、旧进程检查） |
| `.gitignore` | 排除数据库、token、证书、日志 |

页面与交互的完整设计方案（含数据结构、备份恢复策略、无账号共享空间与隐私、统计口径）见源设计文档 `家庭夸优点宝库_设计方案.html`，本仓库只保留可直接部署的代码。
