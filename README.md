# CDT-Monitor Worker ☁️

> [wang4386/CDT-Monitor](https://github.com/wang4386/CDT-Monitor) 的 **Cloudflare Workers 移植版**
> 阿里云 CDT 流量监控与自动化熔断工具，完整保留原版全部功能，零服务器成本部署。

## 功能（与原版 100% 对齐）

- ✅ **多账号聚合监控** — 统一面板管理多个阿里云账号 CDT 流量与 ECS 实例状态
- ✅ **流量熔断** — 阈值自定义（默认 95%），超限自动停机（普通/节省停机）或仅告警
- ✅ **实例保活** — 抢占式实例在工作时段意外关机自动拉起
- ✅ **定时任务** — 每日定时开关机计划（Asia/Shanghai 时区）
- ✅ **通知推送** — SMTP 邮件 / Telegram / Webhook / Bark，支持测试发送
- ✅ **费用分析** — 余额 + 实例当月账单（BSS API，带 6 小时缓存）
- ✅ **历史图表** — 近 24 小时曲线 + 近 30 天柱状图（ECharts）
- ✅ **系统日志** — 动作日志 / 心跳日志双 Tab，自动清理
- ✅ **登录保护** — HMAC 签名会话 Cookie（密钥可由 `SESSION_SECRET` 指定）+ IP 失败锁定（15 分钟 5 次）
- ✅ **组件 API** — `GET /api/v1/status` + Bearer Key，兼容 [CDT-Monitor-scriptable.js](https://github.com/yisaings/surge/blob/main/CDT-Monitor-scriptable.js) 桌面小组件
- ✅ **前端面板** — 原版 Vue + Tailwind 面板，未改动一行 UI 逻辑

## 架构对比

| | 原版 (PHP) | 本版 (Workers) |
|---|---|---|
| 运行环境 | PHP 8 + Nginx + Composer | **Cloudflare Workers（免费额度）** |
| 存储 | SQLite 文件 | **D1 数据库** |
| 定时任务 | Crontab 每分钟 | **Workers Cron Triggers 每分钟** |
| 阿里云 API | alibabacloud SDK | 原生 fetch + HMAC-SHA1 签名（WebCrypto） |
| SMTP | PHPMailer | Workers Socket API 实现（SSL/STARTTLS） |
| 费用 | VPS 月租 | **免费**（10 万请求/天） |

## 部署

### 🚀 方式一：Workers Builds（Git 集成，push 即自动部署，全自动）

连接你**已有的** GitHub 仓库，代码 push 后 Cloudflare 自动重新部署，**无需手动创建/绑定任何资源**（D1 数据库由 wrangler auto-provision 自动创建并绑定）。

1. **连接仓库**
   - Dashboard → Workers & Pages → **Create** → **Workers** → **Deploy with Git**
   - 授权 GitHub → 选择 `justin0406/cdt-monitor-worker` → 分支 `main`
   - 构建/部署命令保持默认（`npm run deploy`）
2. **设置会话密钥**（强烈建议，否则会话密钥会在首次请求时随机生成并存到 D1）
   - 本地执行：`npx wrangler secret put SESSION_SECRET`（随便一段 32 位以上随机串）
   - 可选：`npx wrangler secret put MASTER_KEY`（填 `openssl rand -hex 32` 的输出）——作为密钥加密落盘的主密钥；不设置则从 SESSION_SECRET 派生。**部署后更换会导致已存密文无法解密，需在面板重填各密钥**
3. **添加 Cron 触发器**（监控需要，可选但建议）
   - **Settings** → **Triggers** → **Cron Triggers** → `* * * * *`
4. **初始化表结构**（首次部署后执行一次）
   - 项目 → **Console** 运行（或本地执行）：
   ```bash
   npx wrangler d1 execute cdt_monitor --remote --file=./schema.sql
   ```
5. **完成** — 以后每次 `git push` 到 main 自动重新部署

> 💡 `wrangler.toml` 中 D1 绑定只声明 `database_name` 不写 `database_id`，wrangler 部署时会自动创建同名数据库（若不存在）或复用（若已存在），无需手动绑定。

### 🚀 方式二：一键脚本（全自动）

只需 Node.js 18+，一条命令：

```bash
git clone git@github.com:justin0406/cdt-monitor-worker.git
cd cdt-monitor-worker
./deploy.sh
```

脚本自动完成：登录检查（首次打开浏览器授权）→ 部署（D1 自动创建/复用）→ 初始化表结构。**重复运行安全**。

### 方式三：Deploy Button（一次性部署，仅适合尝鲜）

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/justin0406/cdt-monitor-worker)

点击按钮 → 授权 → 按引导创建资源并部署。⚠️ 每次部署独立，**代码更新不会自动重新部署**，且需要手动处理 D1 绑定，长期使用请用方式一或方式二。

```bash
git clone git@github.com:justin0406/cdt-monitor-worker.git
cd cdt-monitor-worker
npm install
npx wrangler d1 create cdt_monitor        # 把输出的 database_id 填入 wrangler.toml
npx wrangler d1 execute cdt_monitor --remote --file=./schema.sql
npx wrangler deploy
```

部署成功后你会看到 `https://cdt-monitor.你的子域.workers.dev`。

### 初始化系统

浏览器打开上面的 URL → 首次访问进入初始化向导 → 设置管理员密码 → 添加阿里云账号（AccessKey/Secret、区域、实例 ID、流量上限、定时计划）→ 保存。

## 对外组件 API

面板地址之外，Worker 额外暴露一个只读接口，供 iPhone 桌面小组件 / 快捷指令 / 自建脚本使用：

```
GET {面板地址}/api/v1/status
Authorization: Bearer <api_key>
```

- `api_key` 在 **面板 → 系统配置 → API Key** 中查看/复制，可随时重置（旧 key 立即失效）
- 该接口**只读 D1 缓存**，不触发任何阿里云调用，因此可以放心给组件高频轮询
- 同时返回两套结构，方便不同脚本直接复用：
- `data` — 与面板 `?action=get_status` 完全一致（`percentageOfUse` / `instanceStatus` / `cost.monthly_cost`…），适配直接读 `data[0]` 的组件脚本
- `accounts` — 蛇形字段（`percentage` / `instance_status` / `monthly_cost`…），适配 `CDT-Monitor-scriptable.js`

示例（`accounts` 部分）：

```json
{
  "accounts": [{
    "account": "LTAI5tA***",
    "region_name": "中国香港",
    "instance_status": "Running",
    "flow_used": 12.34,
    "flow_total": 200,
    "percentage": 6.17,
    "threshold": 95,
    "monthly_cost": 1.23,
    "currency": "CNY",
    "last_updated": "2026-11-03 12:00:00"
  }],
  "system_last_run": 1793683369
}
```

> 数据由每分钟的 cron 采集，组件拿到的是「最近一次采集结果」，不是实时值。

## 本地开发

```bash
npx wrangler d1 execute cdt_monitor --local --file=./schema.sql   # 初始化本地 D1
npx wrangler dev --local                                          # 本地启动 :8787
curl "http://localhost:8787/cdn-cgi/local/scheduled" -X POST      # 手动触发定时任务
```

## 阿里云权限要求

监控账号的 AccessKey 建议使用 **RAM 子账号 + 自定义最小权限策略**（官方预置系统策略偏宽）：

1. 进入 RAM 控制台 → **权限策略** → **创建权限策略** → **脚本编辑**，粘贴（三个占位符替换成你的实际值）：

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

> ⚠️ 安全建议：不要把主账号 AccessKey 填入。启停权限被精确限制到实例 ARN，即使 AK 泄露也无法操作其他资源。

## 注意事项

- 定时任务按 **Asia/Shanghai** 时区执行（与原版 Docker 一致）
- 定时开关机有 30 分钟补跑窗口：cron 漏跑一两次也会补上，同一计划点当天只执行一次
- 通知渠道 SMTP 依赖 Workers 的 Socket API，免费计划可用；Bark 支持自建 Server
- Telegram 支持自定义 API 代理地址（`proxy_type=custom`）
- 敏感密钥（AK Secret、通知凭据、API Key、管理员密码）以 **AES-256-GCM 加密**存于 D1：可选设置 `MASTER_KEY` 作为主密钥（`openssl rand -hex 32`），未设置时从 `SESSION_SECRET` 派生；旧版本存量的明文会在升级后首次运行时自动重加密
- 数据存在 Cloudflare D1（免费 5GB），请勿公开面板地址
- 前端拿到的密钥一律是掩码（`********后4位`），留空或保持掩码保存表示"不修改"
- 面板接口除非显式标注，均需要登录态；写操作只接受 POST
- 静态资源通过 `static/_headers` 设置长缓存，`index.html` 保持 no-cache，升级后刷新即可生效

## License

MIT
