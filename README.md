# CDT-Monitor Worker ☁️

> [wang4386/CDT-Monitor](https://github.com/wang4386/CDT-Monitor) 的 **Cloudflare Workers 移植版**
> 阿里云 CDT 流量监控与自动化熔断工具，零服务器成本部署。

基于原版 **PHP + SQLite + Crontab** 实现移植而来（对应上游 PHP 时代的功能基线）。上游 2026-07 起已重写为 Go 单进程版（v2），本版未跟进 v2 的全部新功能，差异见 [与原版的差异](#与原版的差异)。

## 功能

**监控与熔断**

- **多账号聚合监控** — 统一面板管理多个阿里云账号的 CDT 流量与 ECS 实例状态
- **流量熔断** — 阈值自定义（默认 95%），超限自动停机（普通/节省停机）或仅告警；超限期间只告警一次，回落到阈值以下自动复位
- **实例级策略** — 单台实例可覆盖全局阈值（按绝对 GB，适合多机共池）与停机模式；停机后回读**真实停机模式**（`StopCharging` / `Stop`），节省停机不可用时自动回退普通停机
- **流量口径按池计算** — 中国内地 20 GB / 非中国内地 200 GB 两个池，同池跨地域合并累计；接口空明细、地域缺失、分页未取全一律判为「读数不可用」，不写 0
- **公网 IP 展示** — 随状态一起采集，面板直接看到实例公网地址
- **费用分析** — 账户余额 + 实例当月账单（BSS API，6 小时缓存）
- **历史图表** — 近 24 小时曲线 + 近 30 天柱状图（ECharts，按需加载）

**自动化**

- **演练模式（DRY_RUN）** — 只走流程、不下发开关机指令：读数/阈值/保活/通知照常，用来验证定时表与窗口配得对不对
- **实例保活** — 抢占式实例在工作时段意外关机后自动拉起：按次数判死（3 次）与过渡态宽限（480 秒），一次连续故障只留一条事件，恢复确认后才收尾
- **定时开关机** — 每日定时计划（Asia/Shanghai），带 30 分钟补跑窗口
- **每日报告** — 每天固定时间推送一次全账号汇总（额度/使用率/剩余/阈值/状态/公网 IP/费用），当天只发一次
- **账号级并行采集** — 多账号同时采集，耗时约等于单账号
- **cron 互斥** — 上一轮超时未结束时跳过本轮，避免重复开关机与重复告警

**通知**

- **四渠道推送** — SMTP 邮件 / Telegram / Webhook / Bark，均支持面板内测试发送

**安全**

- **密钥加密落盘** — AK Secret、通知凭据（SMTP 密码、TG Token/反代 URL、Bark Device Key、Webhook URL/Headers/Body）、API Key 以 AES-256-GCM 加密存于 D1
- **登录保护** — HMAC 签名会话 Cookie + 原子占位限流（单 IP 15 分钟内 5 次、全局 30 次，并发不绕过）
- **密钥掩码** — 前端只拿 `********后4位`，留空或保持掩码即表示不修改；Webhook URL/Headers/Body 与 TG 反代 URL 同样只回显掩码

**接口**

- **组件 API** — `GET /api/v1/status` + Bearer Key，兼容 [CDT-Monitor-scriptable.js](https://github.com/yisaings/surge/blob/main/CDT-Monitor-scriptable.js) 桌面小组件
- **前端面板** — 沿用原版 Vue + Tailwind 设计，新增 Bark 标签页与若干交互修正

## 架构

| | 原版 (PHP) | 本版 (Workers) |
|---|---|---|
| 运行环境 | PHP 8 + Nginx + Composer | **Cloudflare Workers 免费套餐** |
| 存储 | SQLite 文件 | **D1**（免费 5 GB / 500 万行读/天 / 10 万行写/天） |
| 定时任务 | Crontab 每分钟 | **Cron Triggers 每分钟**（带互斥锁） |
| 阿里云 API | alibabacloud SDK | 原生 fetch + HMAC-SHA1 签名（WebCrypto） |
| SMTP | PHPMailer | Workers Socket API（465/SSL、587/STARTTLS） |
| 密钥存储 | 明文 | **AES-256-GCM 加密** |
| 费用 | VPS 月租 | **免费**（Workers 10 万请求/天，单请求 CPU 10 ms） |

采集与展示分离：面板与组件 API **只读 D1 缓存**，所有阿里云调用统一由每分钟 cron 收敛，因此刷新面板不会消耗阿里云 API 配额。

## 部署

### 方式一：Workers Builds（Git 集成，push 即自动部署）

连接你**已有的** GitHub 仓库，push 后 Cloudflare 自动重新部署。D1 由 wrangler auto-provision 自动创建并绑定，无需手动建库。

1. **连接仓库**
   - Dashboard → Workers & Pages → **Create** → **Workers** → **Deploy with Git**
   - 授权 GitHub → 选择仓库 → 分支 `main`
   - 构建/部署命令保持默认（`npm run deploy`）

2. **设置密钥**（**必须在首次访问面板之前完成**）
   ```bash
   npx wrangler secret put SESSION_SECRET   # 会话签名密钥，32 位以上随机串
   npx wrangler secret put MASTER_KEY       # 填 openssl rand -hex 32 的输出
   ```
   - `SESSION_SECRET` 不设置时会自动生成并持久化到 D1，功能正常但不可控
   - `MASTER_KEY` 是密钥加密的主密钥；不设置则从 `SESSION_SECRET` 派生
   - ⚠️ **两个密钥都要在首次访问前设好**。首次访问会触发存量密钥加密，之后再改 `MASTER_KEY` 会导致已存密文无法解密，需在面板重填所有密钥

3. **添加 Cron 触发器**
   - **Settings** → **Triggers** → **Cron Triggers** → `* * * * *`
   - 未配置时面板正常显示，但不会有新数据（会出现「监控心跳异常」提示）

4. **表结构** — 无需手动初始化。Worker 在首次请求时自动建表（幂等）。如需手动执行：
   ```bash
   npx wrangler d1 execute cdt_monitor --remote --file=./schema.sql
   ```

5. **完成** — 以后每次 `git push` 到 main 自动重新部署。

> 💡 `wrangler.toml` 中 D1 绑定只声明 `database_name`、不写 `database_id`，部署时 wrangler 会自动创建同名数据库（若不存在）或复用（若已存在）。

### 方式二：一键脚本

需要 **Node.js 22+**（wrangler 4 要求）：

```bash
git clone git@github.com:justin0406/cdt-monitor-worker.git
cd cdt-monitor-worker
./deploy.sh
```

脚本自动完成：登录检查（首次打开浏览器授权）→ 部署（D1 自动创建/复用）→ 初始化表结构。**重复运行安全**。

### 方式三：Deploy Button（一次性部署，仅适合尝鲜）

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/justin0406/cdt-monitor-worker)

点击按钮 → 授权 → 按引导创建资源并部署。⚠️ 每次部署独立，**代码更新不会自动重新部署**，长期使用请用方式一或方式二。

等价的手动命令：

```bash
git clone git@github.com:justin0406/cdt-monitor-worker.git
cd cdt-monitor-worker
npm install
npx wrangler d1 create cdt_monitor        # 把输出的 database_id 填入 wrangler.toml
npx wrangler deploy
```

部署成功后地址为 `https://cdt-monitor.你的子域.workers.dev`。

### 初始化系统

浏览器打开上面的地址 → 首次访问进入初始化向导 → 设置管理员密码 → 添加阿里云账号（AccessKey/Secret、区域、实例 ID、流量上限、定时计划）→ 保存。

## 对外组件 API

面板之外额外暴露一个只读接口，供 iPhone 桌面小组件 / 快捷指令 / 自建脚本使用：

```
GET {面板地址}/api/v1/status
Authorization: Bearer <api_key>
```

- `api_key` 在 **面板 → 系统配置 → API Key** 中查看/复制，可随时重置（旧 key 立即失效）
- **只读 D1 缓存**，不触发任何阿里云调用，可放心高频轮询
- 数据由每分钟 cron 采集，返回的是「最近一次采集结果」，不是实时值

响应同时包含两套结构，方便不同脚本直接复用：

| 字段 | 说明 |
|---|---|
| `accounts[]` | 蛇形命名，适配 `CDT-Monitor-scriptable.js` |
| `data[]` | 与面板 `?action=get_status` 完全一致，适配直接读 `data[0]` 的脚本 |
| `system_last_run` | 最近一次采集的 Unix 时间戳 |
| `updated_at` | 本次响应的生成时间 |

示例：

```json
{
  "accounts": [{
    "account": "LTAI5tA***",
    "remark": "香港-博客",
    "region": "cn-hongkong",
    "region_name": "中国香港",
    "status": "Running",
    "instance_status": "Running",
    "flow_used": 12.34,
    "flow_total": 200,
    "percentage": 6.17,
    "threshold": 95,
    "monthly_cost": 1.23,
    "balance": "500.00",
    "currency": "CNY",
    "last_updated": "2026-11-14 12:00:00"
  }],
  "system_last_run": 1793683369,
  "updated_at": "2026-11-14 12:00:05"
}
```

> `monthly_cost` / `balance` 仅在开启「成本分析」后有值，否则为 `null`。

## 本地开发

需要 Node.js 22+：

```bash
npm install
npm run db:init                                    # 初始化本地 D1
npx wrangler dev --local --test-scheduled          # 本地启动 :8787
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"   # 手动触发一次定时任务
```

其他可用脚本：`npm run typecheck`（`tsc --noEmit`）。

`static/` 下的 `tailwind-compiled.css`、`vue.global.prod.js`、`echarts.min.js` 是**预编译产物**：
CSS 由 Tailwind CLI 从源码类名生成（`npx tailwindcss -i ./static/input.css -o ./static/tailwind-compiled.css --minify`），
Vue/ECharts 直接取官方 dist 文件放进来。升级时整文件替换，不要手改后再提交。

## 阿里云权限要求

监控账号的 AccessKey 建议使用 **RAM 子账号 + 自定义最小权限策略**（官方预置系统策略偏宽）：

1. 进入 RAM 控制台 → **权限策略** → **创建权限策略** → **脚本编辑**，粘贴（占位符替换为实际值）：

   ```json
   {
     "Version": "1",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": "cdt:ListCdtInternetTraffic",
         "Resource": "*"
       },
       {
         "Effect": "Allow",
         "Action": ["ecs:DescribeInstanceStatus", "ecs:StartInstance", "ecs:StopInstance"],
         "Resource": "acs:ecs:<region>:<主账号UID>:instance/<实例ID>"
       },
       {
         "Effect": "Allow",
         "Action": ["bssapi:QueryAccountBalance", "bssapi:DescribeInstanceBill", "bssapi:QueryBillOverview"],
         "Resource": "*"
       }
     ]
   }
   ```

2. 把策略绑定到 RAM 子账号，用该子账号创建 AccessKey 填入面板。

说明：

- `<主账号UID>`：控制台右上角头像悬浮可见；`instance/` 后的斜杠必须保留
- 同一子账号管理多台机器时，`Resource` 改为数组列出多个实例 ARN
- 不需要「费用分析」就删掉 bssapi 那段
- 懒得精细控制时，可退回系统策略：`AliyunCDTReadOnlyAccess` + `AliyunECSReadOnlyAccess` + `AliyunECSFullAccess`（自动停机/开机需要）

> ⚠️ 不要把主账号 AccessKey 填入。启停权限被精确限制到实例 ARN，即使 AK 泄露也无法操作其他资源。

## 运行机制

理解这几点有助于排查异常：

**采集频率** — 稳态按「接口调用频率」设置（默认 10 分钟）；实例处于 `Starting` / `Stopping` / `Pending` 等过渡态时自动加速到 1 分钟；每个整点强制采集一次以落小时统计点。连续 2 次失败后进入 5 分钟退避，避免把阿里云 API 打满。

**定时开关机** — 计划时刻后 30 分钟内都算「该执行」，cron 漏跑一两次也能补上。去重键为「计划所属日期 + 计划时间」，同一天同一计划点只执行一次；跨零点的计划正确归属前一天。

**流量口径** — CDT 的 `ListCdtInternetTraffic` 只有地域维度，没有实例维度；免费额度按账号两个池算（中国内地 20 GB、非中国内地 200 GB），同池跨地域合并。因此面板上的「已用」是**该账号在该池的合计**，单机阈值请用「实例级阈值 (GB)」。香港（`cn-hongkong`）计入非中国内地池。

**读数不可用 ≠ 0** — 缺 Region、明细为空、`NextToken` 分页没取全，都会判为「读数不可用」并保持上一次的值，避免把面板与历史统计清零。连续 2 次失败进入 5 分钟退避。

**每日报告** — 默认关闭，开启后按设定时间（默认 23:58）推送一次，与定时开关机共用 30 分钟补跑窗口；按日期去重，发送失败也不重试（避免打爆渠道）。

**保活判死** — 两条口径并行，抄自 cdt-management 的换班判死：
- **确实没在跑**（`Stopped` / 读不到状态）→ 按**次数**：试满 3 次 `StartInstance` 还起不来才算失败。不看墙钟 —— 巡检间隔可配，180 秒在 600 秒间隔下只有 0.3 次，和「尝试 3 次」对不上。
- **正在起**（`Starting` / `Pending`）→ 按**时间**：这一阶段不再下发指令、次数不涨，给了 480 秒宽限（Windows 正常开机 2–3 分钟，拿 180 秒卡它等于把慢启动判死）。`Stopping` 同样只观察不打断。
- 次数用满但异常还没持续到 180 秒时先等一等，避免短时间连点把 3 次烧完。

**保活事件** — `events` 表，一次连续故障只有一条 `running`：首次发现建事件并发一条「保活启动」，中间轮次只更新详情（3/10/30/100… 次补里程碑日志），**下一轮读到 `Running` 才收尾**并推「保活恢复」；试满仍失败才关闭并发一条「保活失败」。所以一次故障最多两条通知，而不是每分钟一条。窗口外、保活关闭、流量已熔断时事件静默收尾（不发通知）；面板卡片对进行中的事件显示「处理中 · 已试 N 次」。

**运行窗口** — 保活只在开机时段内动手，规则与 cdt-management 一致：结束晚于开始＝当天内；结束早于开始＝跨天；结束填 `00:00`＝到午夜；起止相同＝全天不限（定时停机的「起止相同」按空窗口处理，两处语义相反是有意的）。时段半截/写坏的配置按「不限」处理 —— 宁可多跑，不能因为一行坏配置把机器钉在停机状态。

**cron 互斥** — 每分钟触发，但上一轮未结束时本轮直接跳过（日志输出 `skipped: previous run still in progress`）。锁有 170 秒 TTL，异常退出后自动恢复。偶发跳过属正常。

**数据保留**（每小时清理一次）

| 数据 | 保留 |
|---|---|
| 心跳日志 | 3 天 |
| 动作日志（info/warning/error） | 30 天 |
| 小时流量统计 | 48 小时 |
| 日流量统计 | 60 天 |
| 账单缓存 | 90 天 |
| 登录失败计数 | 窗口过期即清理（15 分钟） |

**免费额度预算（子请求 / CPU / 账号数上限）**

Workers 免费档每次 invocation 只有 **50 个子请求** 和 **10ms CPU**（D1 绑定调用不计子请求，但受 D1 免费配额约束：读 500 万行/天、写 10 万行/天）。为了让阿里云抖动或多账号时整轮 cron 不被 `Too many subrequests` 打崩，代码里做了三道硬预算：

| 预算 | 常量（`src/aliyun.ts` / `src/monitor.ts`） | 说明 |
|---|---|---|
| RPC 重试 ≤ 2 次 | `RPC_MAX_ATTEMPTS = 2`（首试 + 1 次重试） | 失败交给 `fail_`/`backoff_` 机制下一轮（5 分钟退避）再试，不在同轮里耗配额 |
| 分页 ≤ 2 页 | `TRAFFIC_MAX_PAGES = 2` | `NextToken` 第 2 页还没取完 → `complete=false` → 读数不可用（保持旧值），不返回部分和 |
| 账号并发池 ≤ 2 | `MAX_CONCURRENT_ACCOUNTS = 2` | `settleWithConcurrency` 固定 2 路并发、保留 allSettled 语义 |

单账号单轮最坏子请求账（用于估算账号上限）：

| 场景 | fetch 子请求 | 备注 |
|---|---:|---|
| 常规采集 | ≤ 8 | `getTraffic` 2 页 × 2 次尝试 = 4；`getInstance` 含失败回查 1 次（2 次调用 × 2 次尝试）= 4 |
| 6 小时一次的费用缓存预热 | +2 | 余额 + 账单，仅 `enable_billing=1` 且缓存过期时 |
| 触发一次开关机动作 | +2~6 | `start/stop` 2 次尝试；`stop` 瞬态回查 `getInstance` 最多 +2（回退普通停机再 +2），属低频路径 |
| 通知 | +1~4 | Email（SMTP TCP connect 计 1）+ Telegram + Webhook + Bark，仅事件/告警/日报时 |

**免费档建议 ≤ 2 个账号**：2 账号最坏 ≈ 16（采集）+ 4（预热）+ 4（通知）+ 6（一次开关机）= 30 < 50，留 40% 余量；3 账号常规 ≈ 24、最坏 ≈ 40~45，已接近上限；**4 个及以上账号请用 Workers Paid**（$5/月：每次 invocation 1000 子请求、30s CPU，不再有 10ms CPU 限制）。CPU 侧同理：账号越多单轮签名/JSON 解析越重，2 账号按当前实测余量充足；若你的账号单账号 `ListCdtInternetTraffic` 明细超过 2 页，会一直判读数不可用——可调大 `TRAFFIC_MAX_PAGES`，但按「每页 +2 子请求/账号」重新核算上表。D1 日写入量估算见下文「D1 写入与冷启动（配额友好）」，据此叠加账号数控制总额。

**免费档实测方法**（部署后按此标定，别盲猜）：

1. `npx wrangler tail --format pretty` 实时看日志：`[monitor]` 行、`[monitor] 账号处理异常`、`1102`、`Too many subrequests` 等异常；
2. Dashboard → Workers & Pages → `cdt-monitor` → **Logs**（`[observability] enabled = true` 已开启）逐条看 cron invocation 的 **CPU time / Wall time / Subrequests / Outcome**；`exceededResources` 或 `1102` 即 CPU 超 10ms，子请求超限会直接以异常结束整轮；
3. 压测路径：从 1 个账号起，观察一个「整点强制采集」分钟的 CPU/子请求；再加到 2、3 个账号重复。需要触发重试路径时，可在阿里云侧制造一次限流（或临时填错 AK 观察 4xx 立即失败不重试）；验收标准：最坏分钟内不出现 `Too many subrequests`，CPU 在 Dashboard 中稳定 < 10ms。

**D1 写入与冷启动（配额友好）**

- **冷启动**：`ensureSchema` 先读 1 次 `settings.schema_version`，等于当前版本直接返回（isolate 内再缓存，后续请求 0 次 D1）；首次部署/升级时才跑 DDL，且把全部建表/索引语句、老库补列 `ALTER`、旧版 `login_attempts` 重建和版本号写入合并成 **一次 `db.batch()`**（原来冷 isolate 要串行 23–27 次往返）。
- **租约**：`acquireLease` 改为单条 `INSERT … ON CONFLICT(account_id) DO UPDATE … WHERE expires_at < ?`（按 `meta.changes` 判抢到），每账号一轮从 UPDATE+INSERT+DELETE 三次写降为 upsert+DELETE 两次。
- **锁 + 最后运行时间**：`releaseMonitorLock(holder, lastRunAt)` 把「条件释放锁」与写 `last_monitor_run` 合并为一次 `db.batch()`，每分钟少一次独立写往返。
- 免费 D1 写额度 10 万行/天：稳态每分钟固定写 ≈ 锁 1 + 释放/最后运行 2（同一 batch）+ 每账号 2；按此仍建议免费档 ≤2 个账号（与上面的子请求预算一致），更多账号请上 Workers Paid。

**面板与静态资源** — 登录后日志每 30 秒轮询、状态卡片每 60 秒低频轮询（仅 `document.visibilityState === 'visible'` 时请求，首次延迟 5 秒与日志轮询错开，手动刷新与轮询不并发）；图表 `resize` 只挂一个模块级监听，关闭/重开/卸载时移除并 dispose，打开图表用 `Vue.nextTick` 等渲染完成。`wrangler.toml` 的 `run_worker_first = ["/", "/index.html", "/api/v1/*"]` 让 `vue.global.prod.js` / `echarts.min.js` / `tailwind-compiled.css` / `icon.png` 由 Assets 直接返回（不唤醒 Worker、不占 10 万请求/天额度）；`/?action=...` 与 `/api/v1/*` 仍进 Worker。该数组形态已通过 `wrangler deploy --dry-run` 校验，**真实边缘路由行为部署后请实测一次**：登录/刷新（`/?action=get_status`）正常、静态资源 200 且响应头带 HSTS（若 `/?action=` 异常，把 `run_worker_first` 临时改回 `true` 即可回滚）。

**时区** — 所有定时逻辑按 **Asia/Shanghai** 计算（与原版 Docker 一致），与 Worker 运行所在地无关。

## 常见问题

**面板显示「监控心跳异常：计划任务可能未运行」**
Cron 触发器未配置或未生效。检查 Settings → Triggers → Cron Triggers 是否有 `* * * * *`。

**部署后页面报「数据库连接失败」**
D1 未正确绑定。检查 `wrangler.toml` 的 `[[d1_databases]]` 与部署日志中的绑定信息。

**日志持续出现 `skipped: previous run still in progress`**
说明单轮采集稳定超过 60 秒。偶发正常；持续出现时检查是否有账号卡在重试退避中（阿里云接口超时）。

**邮件发不出去**
Workers 禁止 25 端口出站。请使用 **465（SSL）** 或 **587（STARTTLS）**。若服务商要求 25 端口则无法在本平台使用。

**忘记管理员密码**
无找回功能。需在 D1 中清除 `admin_password` 后重新进入初始化向导：
```bash
npx wrangler d1 execute cdt_monitor --remote --command "DELETE FROM settings WHERE key='admin_password'"
```

**改了 MASTER_KEY 后所有密钥失效**
这是设计行为（旧密文无法解密）。在面板中重新填写各账号 AccessKey Secret 与通知凭据即可。

## 安全说明

- 敏感字段（AK Secret、SMTP 密码、Telegram Token / 反代 URL、Bark Device Key、Webhook URL / Headers / Body、API Key）以 AES-256-GCM 加密存储，主密钥来自 `MASTER_KEY`，未设置时从 `SESSION_SECRET` 经 HKDF 派生
- **管理员口令存 PBKDF2-HMAC-SHA256 哈希**（`pbkdf2$迭代数$盐$哈希`，默认 6 万次迭代，随机 16 字节盐），不可逆；旧版可逆密文在**下次登录成功时自动升级**，不需要迁移脚本。付费计划可把库里 `pwd_iterations` 调到 200000 以上（只影响新口令）；口令最短 10 位（服务端校验）
  - 为什么是 6 万而不是 OWASP 的 60 万：Workers 免费计划单请求 CPU 只有 10ms，PBKDF2 是纯 CPU 活，迭代太高会直接撞 CPU 上限（1102 → 登录 500）。配合「5 次失败锁 15 分钟」的口令爆破防线，6 万次足够
  - **免费档实测方法（本轮保守保持 6 万未改）**：部署后在免费实例上连续登录几次，用 `npx wrangler tail --format pretty` 看 `login` 请求的 CPU 时间与是否出现 1102/500；若报 1102 或 CPU 贴近 10ms，先把 D1 的 `pwd_iterations` 调到 40000 并重设一次口令（新哈希按新迭代数生成），仍不行再把 `src/auth.ts` 默认 `PBKDF2_ITERATIONS` 降到 40000–50000（旧哈希自带迭代数，不受影响）
- 旧版本升级上来的明文数据，会在首次运行时自动重加密（幂等）；Webhook URL/Headers/Body 与 TG 反代 URL 读路径兼容旧明文、写路径自动加密，面板只回显 `********后4位`
- **登录限流原子化**：先原子占位（IP 桶 5 次/15 分钟 + 全局桶 30 次/15 分钟）再校验口令，并发请求各自拿到递增计数，第 6 个直接拒绝不跑 PBKDF2；登录成功清零两个桶
- **配置保存**：服务端对 `api_interval`（60–86400）、`traffic_threshold`（1–100）、`notify_port`（1–65535）做夹取，停机模式等枚举非法直接拒绝；只更新 payload 里出现的字段（合并式保存），局部调用不会重置其它配置或清空账号
- 会话为 HMAC 签名 Cookie（7 天有效，HttpOnly + SameSite=Lax），无服务端会话表；token 形如 `ts.epoch.uuid.sig`
  - **epoch 机制**：库里的 `session_epoch` 计数器，**改口令、点「退出登录」或点「退出其他设备」时 +1**，所有旧 cookie 立即失效——这是无状态运行时里唯一能做「强制下线」的手段（否则只能等 7 天自然过期）。改口令时当前设备会换发一张新 epoch 的 cookie，不会把自己踢出去
  - 首启 `setup` 用 `setup_lock` 原子占位（60 秒陈旧自动过期），并发初始化只放行一个；`clearCookie` 的 `Secure` 属性与 HTTPS 签发时一致
- **CSRF**：带 Cookie 的写操作必须带自定义头 `X-CDT-CSRF: 1`。跨站表单/图片请求加不了自定义头，带头的跨站 fetch 会先触发预检并被同源策略挡下；前端在每个写请求上统一补这个头
- 所有写操作只接受 POST；Worker 响应与静态资源统一附带 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`（禁用定位/麦克风/摄像头）与 `Strict-Transport-Security: max-age=31536000`（HSTS）
- 数据存于 Cloudflare D1，**请勿公开面板地址**

## 与原版的差异

**本版独有**

- 组件 API（`/api/v1/status`）与 Bark 通知渠道
- 密钥加密落盘、cron 互斥锁、账号级并行采集、30 分钟补跑窗口

**上游 v2 已有、本版未跟进**

- 每日流量日报的「按定时时段统计消耗」口径（本版是当日快照汇总，不是分时段增量）
- 每实例级保活开关（本版保活仍是全局开关）
- 换班组/流量均衡/DDNS（需要多机协同，本版按单机保活演进）
- 五字段 Cron 表达式定时
- 实例公网 IPv6 展示（本版只取 IPv4）
- 钉钉 Webhook 加签

## License

MIT。本版为 [wang4386/CDT-Monitor](https://github.com/wang4386/CDT-Monitor)（Copyright © 2026 青柠）的 Cloudflare Workers 移植，遵循上游同一许可证；详见 [LICENSE](./LICENSE)。
