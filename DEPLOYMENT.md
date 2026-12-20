# Linux 部署与账户操作

浏览器访问同一 HTTPS 站点，页面、API 和 WebSocket 都经过同一台反向代理。后端监听 127.0.0.1 的 8765 端口。当前版本在一个进程内维护登录会话、行情流和撮合状态，每个数据库运行一个衡川进程。重启会注销所有会话。个人债券库、研究记录、模拟账本、偏好和快照保存在数据库。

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
