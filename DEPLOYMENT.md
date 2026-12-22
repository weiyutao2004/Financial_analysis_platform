# Linux 部署与账户操作

浏览器访问同一 HTTPS 站点，页面、API 和 WebSocket 都经过同一台反向代理。后端监听 127.0.0.1 的 8765 端口。当前版本在一个进程内维护登录会话、行情流和撮合状态，每个数据库运行一个衡川进程。重启会注销所有会话。个人债券库、研究记录、模拟账本、偏好和快照保存在数据库。

## v0.16.0 从已部署版本升级

如已按本指南部署到 /opt/hengchuan，请先确认数据库备份可用。下列代码前三行以应用所有者身份在已有 main 分支执行，最后一行由有权限的运维用户执行。prepare 会更新虚拟环境和重建前端。不要重新生成密钥或初始化账户。

```sh
cd /opt/hengchuan
git pull --ff-only origin main
sh deploy/linux.sh prepare
sudo systemctl restart hengchuan.service
```

升级保留原数据库。服务启动时额外创建 strategy_grants、strategy_versions、strategy_drafts、etf_deployments 和 etf_session_decisions 等表。备份应覆盖这些表。一个数据库只启动一个应用进程，任务队列与账户调度由这个进程负责。更新后请在浏览器强制刷新一次。

新版本将盘中杠杆和每手规模固定在账户上。旧仓位按原规则估值并只允许平仓。更新客户端后新开盘中账户才能开仓。若使用 CDN 或反向代理缓存静态资源，请同时更新入口 HTML。Monaco 和编辑器工作线程从同一站点的 assets 目录加载。

### 可选的 Python 策略执行

内置策略、行情、账户和普通研究功能可直接使用。要在网页执行个人代码，在 Linux x86_64 主机以应用所有者身份执行以下步骤。可以在 prepare 之后、重启服务之前安装。

```sh
cd /opt/hengchuan
.venv/bin/python -m server.install_runtime
```

安装器下载 [CPython/WASI 3.14.11](https://github.com/brettcannon/cpython-wasi-build/releases/download/v3.14.11/python-3.14.11-wasi_sdk-24.zip)。若服务器不能访问 GitHub，可将同一 ZIP 离线传入，以文件路径作为最后一个参数。首次解压校验 SHA-256，每次启动子进程再校验 Wasm 文件。出现 `CPython WASI 3.14.11 ready` 表示自检成功。保留 data/cpython-wasi-3.14.11 和可写的 data/cache。不要把 data 暴露为静态目录，限制本机其他用户修改应用、标准库和缓存的权限。服务端临时关闭自编策略可在环境文件中设 `BOND_DISABLE_WASI=1` 并重启。移除变量后再恢复。

1. 管理员在「数据维护 → ETF 数据维护」选择基金并配置每日更新。日线采集和用户每日计划分别启用。
2. 管理员默认可验证自己的 Python 项目，仍需可用的 WASI 环境，沿用资源限制和数据隔离。纯管理员没有自动交易权限。在「账户与权限 → 策略授权」按人授予 Python、仅观察、自动模拟权限，分别设置 UTC 截止日、每日验证次数及同时运行账户上限。普通用户默认关闭。非公网本地合并账户默认可用。变更授权会取消该用户进行中的代码任务，暂停每日计划。重新授权后需本人手动重新启用。
3. 先对受邀用户开放，监控 CPU、内存、磁盘与服务日志。管理员页面的运行状态仅检查依赖和文件是否存在，实际安装务必执行自检。缺少运行时，用户仍能保存版本。主服务不会改用本机 Python 直接执行投稿。
4. 代码在独立子进程的 Wasmtime 中执行。访客仅能读预开放的标准库和平台发来的 JSON。没有网络、数据库、宿主环境或密钥挂载。单次沙箱限制 192 MiB 线性内存、75 秒墙钟时间、CPU 时间、指令预算和输出容量。宿主进程与编译器还需额外资源。此配置共享服务器内核，公网使用时需跟踪 Wasmtime 和 Python 安全更新、限制请求速率并定期做隔离审计。运行环境升级需重新核验固定版本与摘要。

内置模型依赖 scikit-learn 和 LightGBM。Debian 或 Ubuntu 精简镜像若缺少 OpenMP 运行库，请由系统管理员安装 libgomp1。使用其他 Linux 发行版请安装对应的 libgomp 包。准备后可运行 `.venv/bin/python -c "import sklearn, lightgbm"` 检查依赖。仍然只运行一个应用进程，不需要 GPU 或独立消息队列。

启动会在原数据库自动创建版本来源、长期研究档案、研究令牌、实验与 ETF 模拟账户表。保留原账户、行情和回测。重启后在个人工作区检查「策略研究 → 数据与因子」。若还没有日线，请管理员在「ETF 数据维护」选择至少两个品种并执行一次。长期档案需另行按品种导入，普通实验不依赖它。见 [策略研究指南](ETF_LAB.md) 和 [ETF 维护与 CSV 补录](BOND_ETF.md)。

对外研究 API 需要反向代理转发 Authorization 头，避免在日志中记录该请求头。个人令牌仅用于读取公共研究数据。实验和模拟账本随数据库备份，预留足够空间。未启用每日计划的账户需要手动同步日线。

## 1. 准备环境

以专用的非 root 系统用户在仓库根目录操作。安装 Python 3.12、venv、Node.js 24 和 npm。用服务管理器为命令行和服务注入同一组环境变量。建议使用独立 PostgreSQL 数据库，将 `DATABASE_URL` 设置为 SQLAlchemy 的 `postgresql+psycopg` 连接串。未设置时使用 `data/bonds.db`。

```sh
umask 077
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm --prefix client ci
npm --prefix client run build
```

在安全终端运行一次 `.venv/bin/python -m server.accounts key` 生成主密钥，以服务管理器的受限环境文件或密钥服务保存为 `BOND_MASTER_KEY`，并设置 `BOND_PUBLIC=1`。如果迁移已有加密配置，应使用原主密钥，本地模式自动生成的密钥在 `data/workspace.key`。不要在命令行参数、仓库、日志或工单中记录真实密钥。密钥用于加密 TOTP 秘密和管理面板保存的行情凭据，需与数据库分开备份。使用 HTTPS 和受限的数据库账户，妥善保护数据目录及备份。

## 2. 初始化与日常操作

先确认终端与服务使用相同的数据库、主密钥和公网模式。服务器须正确同步时间。以下各命令均在项目根目录执行。

```sh
.venv/bin/python -m server.accounts create ops --role admin --mfa
.venv/bin/python -m server.accounts invite
.venv/bin/python -m server --port 8765
```

按提示输入强密码并把 TOTP 密钥加入验证器。公网管理员登录须同时提供密码与当前六位动态验证码，同一个时间窗口的验证码仅能成功登录一次。缺少主密钥或没有已启用二次验证的管理员时，服务会拒绝启动。若沿用本机首个双权限账户，可在停服时用 `.venv/bin/python -m server.accounts reset 用户名 --mfa` 设置新密码和 TOTP，替代另建管理员。请先在可信网络确认配置有效，再开放代理。

- `admin` 管理公共数据、共享行情、邀请码和普通账户的删除与恢复，可查普通用户登录名、注册与最近登录时间以及状态。无法从后台读取个人持仓、模型密钥和研究内容。
- `user` 可使用全部个人功能。邀请码只创建该角色，单次使用。可从「管理后台 → 邀请码管理」生成、查看状态或作废，默认有效 24 小时，可设 1 至 720 小时。用安全渠道单独分发。也可在服务器执行 `.venv/bin/python -m server.accounts create alice --role user`，按提示设置密码。可选加 `--mfa`。
- `both` 同时提供管理功能和自己的个人空间。只给需要这两种权限的操作员。角色无法从网页修改。服务器和数据库运维权限仍可接触底层数据，须限制操作人员。
- 旧数据库中的 `local` 或旧版 Basic 登录名须显式认领。先备份并停用原凭据，确认旧账本实际归属，再执行 `.venv/bin/python -m server.accounts create alice --role user --claim local`。同一个旧账本只可绑定一次。不可通过在网页注册同名账户获得其他人的资料。
- 删除普通用户或本人注销前先导出资料。需操作者密码，启用二次验证时还要输入未用过的当期验证码。管理员或双权限账户无法通过此入口删除。注销立即使原会话失效，冻结模拟交易。7 天内管理员可恢复，用户下次登录须确认重新启用账本。冻结期间不撮合，恢复后持仓费按实际时间计算，跳空可能触发强平。
- 启动时和运行中每 30 秒检查清理期限。到期清理用户、偏好、债券库、研究记录、模拟账本与训练数据，保留公共行情、去掉使用者关联的邀请码历史和操作审计。备份另按部署方策略管理，回滚备份时留意已经注销的账户。升级前保留停服备份，多品种账本写入后回退旧版需恢复配套备份。
- 忘记密码时，运维人员停服后执行 `.venv/bin/python -m server.accounts reset alice`，再重启清除原有会话。加 `--mfa` 可重新绑定动态验证码。个人网页改密会立即注销该账户全部会话。
- 仅在受信任的本地 API 兼容场景可显式启用旧 `BOND_USERS`。旧 Basic 用户无法刷新公共行情或进入管理后台。迁移后移除该变量。公网模式禁用 Basic 和本机初始化码。

## 3. HTTPS 入口

以下 Nginx 片段需放进已有合法证书、固定域名的站点。限制外部访问到 HTTPS，拒绝未知 Host，防火墙不要开放后端与数据库端口。访问日志可只记 `$uri`，避免记录查询参数、请求体、Authorization 和 Cookie。

```nginx
# http 层
map $http_upgrade $hc_connection {
    default upgrade;
    '' close;
}
limit_req_zone $binary_remote_addr zone=hc_login:10m rate=10r/m;

# 放在指定域名的 HTTPS server 块内
client_max_body_size 8m;
proxy_http_version 1.1;
proxy_set_header Host $http_host;
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection $hc_connection;
proxy_read_timeout 180s;
location = /api/login {
    limit_req zone=hc_login burst=5 nodelay;
    limit_req_status 429;
    proxy_pass http://127.0.0.1:8765;
}
location / {
    proxy_pass http://127.0.0.1:8765;
}
```

保留浏览器的 Origin，禁用登录和 API 缓存，不添加跨域通配符。公网模式使用 Secure、HttpOnly、SameSite=Strict 的主机 Cookie，会话有效期 8 小时。登录失败有进程级频率限制，建议另在外层配置限流、连接上限、监控和告警。不要用 Vite 开发服务器对外提供服务。

## 4. 上线核验

1. 用两个独立浏览器配置文件激活不同账户，第三个登录管理员。检查个人自选、债券库、研究记录与模拟盘。管理员只应看到基本资料。用普通账户验证无法同步或发布快照。
2. 管理员在「行情接入」配置新签发的 OANDA Practice 凭据，验证报价、分钟线和行情流。已向其他人或聊天提供过的令牌应先撤销。休市心跳不能代表可以成交。开市后核实双边报价时间、WebSocket 状态并用小额虚拟头寸试单。模拟订单只在本系统撮合。
3. 个人模型配置按登录会话保存在服务器内存，退出后重新填写。访问模型服务会产生外部请求，费用和隐私按实际服务商条款执行。测试时可先用手动盲测或五期动量。
4. 公共快照和已订阅报价对登录用户共享，支持导出。上线前核实各数据源的展示、再分发和导出权限。平台没有按数据供应商授权分发的机制。未经许可的订阅不要开放给其他用户。
5. 升级前备份数据库、主密钥和行情配置。回退代码前停服并按需要还原匹配的备份。管理后台恢复快照只会新建一个行情版本，无法恢复账户数据或撤销模拟成交。

## 5. 历史分钟库与对战

- 启动服务时自动建表。每个数据库只运行一个服务进程，不开启多个 worker。确认服务器可通过 HTTPS 访问 `api-fxpractice.oanda.com`，盘中行情另需 `stream-fxpractice.oanda.com`。配置变更后先在「行情接入」确认生效。
- 在「历史行情管理」只勾选需要留存、账户支持且已订阅的品种。页面默认显示过去一年，建议先取一周测试。按 UTC 整日分批下载，每批一个品种一天。下载与核对共用一个后台任务。暂停后点「继续任务」，重启后也可从中断处继续。新建任务会替换上一次任务的续传信息，已保存的历史仍在。
- 「增量下载」跳过已存日期。「重拉补缺」合并同日行情，同分钟采用新报价，保留本次响应未覆盖的旧分钟。「核对源数据」只读取和比较。先按[核验说明](DATA_QUALITY.md)检查样本数、差异和缺口，确认后再增加时间范围。未返回报价的日期不创建空行情。
- `fx_m1_days` 存储按天压缩的双边价、中间价和报价次数。`fx_m1_job` 保存任务进度。「清理所选区间」会删除选中品种及日期的共享分钟数据。取消订阅只停止后续抓取，留存的行情仍可用于训练。若要移出随机池，请清理该品种的全部日期。
- `fx_matches` 按账户保存每场的行情副本、交易记录与版本。清理共享分钟库不删除私人训练。注销账户到期清理时一并删除。管理页的压缩数据量不含索引、日志、备份和训练副本。定期监测实际磁盘占用，清理记录后数据库也可能保留空间以供重用。
- 公开服务建议采用 PostgreSQL，在代理层为创建训练及模型请求配置合理的限流。上线前核实历史数据的存储、向用户展示、导出和传给外部模型的权限。MA20 在服务器本地运行，无需向模型服务商发送数据。

## 6. v0.12.0 的 Linux 安装与守护

现有安装可继续使用原启动方式。调度器随 FastAPI 启动，计划在数据库中保存，浏览器退出不影响运行。每个数据库保持一个服务进程，无需额外创建下载用的 cron 或第二个应用实例。Nginx 按第 3 节同时代理 `/api/home/ws` 和 `/api/live/ws`，关闭代理缓存。后端只绑定 127.0.0.1。首页可降级到同源只读 HTTP 接口 `/api/home/quotes`，新快照检查使用 `/api/market/latest`。两者均沿用登录和工作区校验，请确保代理保留 `X-Workspace` 并禁用缓存。盘中模拟仍需 WebSocket。

仓库提供可选的 systemd 配置。以下步骤针对使用 systemd 的 Debian / Ubuntu，以及已准备好的专用非 root 账户 `hengchuan`。请先安装 Python 3.12、venv、Node.js 24、npm 和与 PostgreSQL 服务器匹配的客户端工具。将仓库置于 `/opt/hengchuan`。更新已有实例前先停服并制作可恢复备份。

1. 使用应用账户构建，工作目录为项目根目录。脚本不会安装系统软件或创建公网用户。

   ```sh
   cd /opt/hengchuan
   sh deploy/linux.sh prepare
   ```

2. 按第 1、2 节初始化数据库和管理员。创建仅 root 可读的 `/etc/hengchuan.env`，每行一个变量，不写 `export`。设置 `BOND_PUBLIC=1`、`BOND_MASTER_KEY` 和 `DATABASE_URL`。使用与初始化相同的配置。若省略数据库地址，服务和备份都使用 `/opt/hengchuan/data/bonds.db`。服务进程需要对 `data` 有写权限。已迁移用户请保留原主密钥。在管理后台设置行情时，环境文件里无需填写任何 OANDA 变量。
3. 检查 `deploy/` 中的安装脚本与服务文件。在应用目录用管理员权限安装两个服务及备份定时器。命令会将同名 unit 更新到 `/etc/systemd/system/` 并启用开机启动。已运行的实例需显式重启以加载新版本。

   ```sh
   sudo sh deploy/linux.sh install
   sudo systemctl status hengchuan.service
   sudo systemctl list-timers hengchuan-backup.timer
   sudo systemctl start hengchuan-backup.service
   sudo journalctl -u hengchuan-backup.service -n 20
   ```

4. 检查本机 HTTPS 入口、MFA 和权限后开放公网。在「行情接入」验证新令牌并应用订阅。进入「自动维护」，选择要在首页显示及需要入库的品种，设定回补时间和是否修复。自动维护与每日多市场快照默认关闭。保存后先核对一周的数据和日志，确认无异常再增加品种或时间范围。
5. 服务异常退出由 systemd 拉起。主动停服后请使用 `sudo systemctl start hengchuan`。重启后原会话失效，调度器自动恢复，已经主动暂停的手动任务仍需管理员继续。系统时钟应通过 NTP 同步。任务设置和日志按北京时间展示，历史日期和缺口区间按 UTC 展示。手动下载仍优先，较大的手动任务可能延迟定时归档。

### 备份与恢复

- 每日 UTC 01:30 由 `hengchuan-backup.timer` 调用 `deploy/backup.py`。SQLite 在线备份后执行完整性检查。PostgreSQL 使用 `pg_dump` 自定义格式，并使用 `pg_restore` 完整读取检查。脚本只在校验成功后将临时备份发布为 `/var/lib/hengchuan-backup/hengchuan-<UTC时间>`。
- 备份同时复制存在的 `data/oanda.enc`。主密钥、环境文件、手工导入源文件及外部证书请另行安全备份。备份含账户和模拟交易数据，应限制访问、加密并保留异机副本。脚本不会自动删除旧备份，需按可用空间及组织保留要求轮转。自动维护页的磁盘数值只代表应用数据目录所在分区。
- 定期在隔离环境恢复演练。SQLite 使用备份目录的 `bonds.db` 建立独立副本，PostgreSQL 可运行 `pg_restore --exit-on-error --no-owner -d <空的测试数据库> <备份目录>/database.dump`。核对用户、快照、历史分钟和训练记录。恢复库中的自动调度设置也会生效，演练时请隔离外网和生产凭据。切换生产数据库前先停服并保留当前库。
- 日志核查可用 `sudo journalctl -u hengchuan -n 100`。生产反向代理日志请省略查询字符串。访问外部数据源前确认共享、展示、导出与存储许可。
