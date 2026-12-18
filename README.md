# 衡川固收研究终端

面向日终研究的 C/S 应用。服务器提供 FastAPI、QuantLib、行情快照与持仓存储，React 客户端在浏览器或独立桌面窗口中使用。已验证 Python 3.12、Node.js 24、PostgreSQL 16 和 Chromium。

## 快速启动

在解压后的项目根目录操作。发布压缩包内有已构建的 client/dist 和采集于 2026-12-18 的只读研究样本来源快照，默认写入本地 SQLite 库。单独的 Git 源码需先构建客户端。

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python -m server
```

Windows 在 PowerShell 中可用 `py -3.12 -m venv .venv`、`.venv\Scripts\python.exe -m pip install -r requirements.txt` 和 `.venv\Scripts\python.exe -m server`。本机默认端口 8765。服务运行时，另开终端执行 `python desktop.py`，也可在浏览器输入 `127.0.0.1:8765`，使用浏览器的安装应用功能。

首次启动空库会自动采集。打开“数据源”核对观测日期、批次状态和跨源偏差。用“刷新数据”手动更新。顶部快照选择器回看最近 50 份行情，持仓始终显示当前版本。服务停止后再备份 SQLite 数据库或用 PostgreSQL 的备份工具。

## 客户端与服务端分开使用

- 桌面端只需复制 desktop.py 和安装 Python、Chrome 或 Edge。将 BOND_SERVER 设置为服务器的 HTTPS 根地址，运行 `python desktop.py`。客户端没有数据库凭据。
- 单机开发默认用 data/bonds.db。在 Linux 开发机安装 requirements-dev.txt 后，可改用 `python -m server --postgres` 启动本机 PostgreSQL，数据放在 data/pg，使用独立数据库。两种模式的持仓与快照各自保存。
- 团队使用已有 PostgreSQL 时，将 DATABASE_URL 设置为 SQLAlchemy 的 postgresql+psycopg 连接串。通过安全环境配置注入 BOND_USERS，内容为用户名映射到 password 与 readonly 字段的 JSON 对象。开启后采用 HTTP Basic 登录，每个账号独立持仓。只读账号可以计算和下载，禁止覆盖持仓和刷新全局行情。凭据须由部署者配置。
- 服务默认只监听回环地址。跨机器访问时，先配置 BOND_USERS，再通过同机 HTTPS 反向代理转发到 8765，限制入口与请求大小。首次启动只运行一个服务进程，刷新锁为进程内锁。
- 可选 Tauri 2 桌面壳位于 client/src-tauri。安装对应平台的 Rust/Cargo 和 WebView 构建依赖后，在 client 目录执行 `npm ci`、`npm run desktop`。启动时读取 BOND_SERVER。当前云机的 Web 客户端已测试，原生安装包尚未构建。

## 研究工作流

1. 在市场概览比较同日曲线、关键期限和历史利差。关键期限按观测记录数回看。曲线图横轴按标准期限等距展示。国债即期页按相邻折现因子计算年化区间远期，假设年复利。
2. 债券库提供 24 只由曲线生成的模型券，品种为国债、国开债和美债。票息取最近的 0.25 个百分点。模型券只用于演练，实际证券从文件导入。下载 CSV 模板后可转成 XLSX，使用首个工作表，单次上限 500 行、2 MB。导入预览确认后按代码合并，重复提交会校验持仓版本。
3. 模板字段为 code、market（cn / cdb / us）、settle、maturity、coupon（年票息百分数）、frequency（1 或 2）、ytm（百分数）或 clean（每百元净价）、face（原币面额）。日期用 YYYY-MM-DD。source 可留空，系统将文件标为 file。净价与收益率仅填一项。面额 0 表示仅存入债券库，正面额纳入持仓，持仓结算日须一致。
4. 单券按固定票息、无期权、到期一次还本、规则付息和 Actual/Actual ISMA 计算，付息日不作假期顺延。采用对应频率复利。利差使用同期限基准的线性插值。组合按币种分别汇总，对所有持仓收益率平行冲击后重估。录入的持仓估值输入固定，切换市场快照不会自动重定价。
5. 外汇套息按已知到期美元金额进行远期对冲。输入三个月回报与融资成本，费用仅计入未包含在成交价格中的部分。历史回放使用月末周一至周五参考汇率，固定其余假设，三个月窗口相互重叠。验证交易可行性还需要可执行远期、实际融资、交易日历、双边报价和准入数据。

## 开发与测试

```bash
python -m pip install -r requirements-dev.txt
npm --prefix client ci
npm --prefix client run build
python -m pytest -q
python -m server.sync
python -m server.audit
```

在根目录运行上述命令。CLI 使用 DATABASE_URL 对应的库，未配置时使用 SQLite。开发模式下，后端启动后运行 `npm --prefix client run dev`，Vite 会代理 API 请求。服务端的 /docs 提供接口说明，写入与计算请求带上 X-Bond-Desk 请求头，值为 1。外部来源及复验方法见 [数据质量报告](DATA_QUALITY.md)。
