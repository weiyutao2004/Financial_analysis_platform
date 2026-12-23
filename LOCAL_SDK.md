# 衡川官方 Python SDK 1.0.0 · 统一回测引擎 1.0.0

适用于衡川研究 v0.20.0。网页编辑器和本地 IDE 共用同一个策略文件、因子计算、样本切分、训练和 ETF 日线账本。完整的策略接口、因子顺序、数据单位和 AI 提示见 Kit 内的 `docs/PythonAPI.md`。示例仅用于验证工作流程。所有交易均为模拟。

## 1. 首次安装

1. 登录「策略研究 → Python SDK」，下载完整 Kit。可展开历史版本核对 ZIP 的 SHA256。每个版本解压到独立目录，保留原始 ZIP。不要混入旧的 hengchuan.py。不要从其他来源安装同名包。
2. 使用 Linux x86-64 或 Windows 的 WSL2，准备 CPython 3.12 和 venv。在解压目录运行以下命令。安装器检查 VERSION.json 中的文件摘要，安装固定依赖、两个 wheel、校验过的 CPython WASI 3.14.11，并检查版本与跳空成交。首次安装需要下载依赖和运行时。IDE 解释器选择此目录的 .venv/bin/python，工作目录设为解压根目录。

```sh
sh install.sh
. .venv/bin/activate
cp .env.example .env
chmod 600 .env
python -m hengchuan check 1.0.0 1.0.0
```

Windows 原生调试用 `install.bat --native`、`.venv\Scripts\activate.bat`，Linux 调试可用 `sh install.sh --native`。此参数跳过 WASI 安装。运行时仍需显式选择 native。原生执行拥有本机进程的权限，只对自己信任的代码和恢复目录使用，第三方包、系统时间和随机源可能造成差异。正式对账和 A 托管请使用默认 WASI。

3. 进入「策略研究 → 令牌管理」按需申请。填写工作目录的 .env，系统环境变量优先。HENGCHUAN_URL 为 HTTPS 站点根地址，如 https://research.example.org，不含 /api。环回地址可使用 HTTP。只下载数据和本地回测仅需第一类令牌。切勿把 .env、待发文件、私有报告、源码或模型传给 AI 或提交到公共仓库。

| 前缀 | 变量 | 授权边界 |
|---|---|---|
| hc_ | HENGCHUAN_TOKEN | 只读行情、因子目录、快照。无法写入策略或账户 |
| hcs_ | HENGCHUAN_STRATEGY_TOKEN | 本人的版本与实测。按需选 read、upload、freeze、deploy。发起复核需 read 和 upload |
| hca_ | HENGCHUAN_AGENT_TOKEN | 仅绑定一次 B 实测的任务和信号。另填 HENGCHUAN_RUN 和 HENGCHUAN_VERSION。自动拉取行情另需 hc_ |

仅网页登录会话可签发、轮换和撤销。完整值只显示一次。轮换保留原权限、实测绑定及到期时间，旧值立即失效。工作区的本地策略、Python、观察和自动模拟权限仍由管理员控制。

## 2. 下载、回测、复现与核对

```sh
python examples/download_data.py
python examples/run_backtest.py --offline
python examples/run_backtest.py --offline --strategy strategies/momentum.py --output reports/momentum
```

也可直接运行 `python examples/run_backtest.py`。默认下载 511090 和 511360 的已入库版本，在共同日历中选取最近一段满足要求的区间，最多 480 日，按 60% / 20% / 20% 切分。可用 --symbol 和 --benchmark 更换标的。需两只均已入库、至少 100 个连续可用交易日。可选 ridge、momentum、multi_factor 和 duration 四个示例。duration 还依赖利率快照。--native 仅供本地调试。为每次需要保留的研究指定不同的 --output，默认路径会重复使用。

以下是 IDE 驱动脚本。网页只粘贴 strategies/ridge.py 的内容。ctx.params 接收相同 JSON 参数。

```python
import hengchuan as hc

packet = hc.load_snapshot("data/snapshot.json")
days = packet["data"]["calendar"][-150:]  # 请先确认这段行情完整
result = hc.backtest("strategies/ridge.py", packet,
    name="债券 ETF 岭回归", symbol="511090", benchmark="511360",
    train=(days[0], days[89]), validation=(days[90], days[119]),
    test=(days[120], days[-1]), parameters={"alpha": 1.0, "weight": 0.7},
    capital=100000, commission=1, minimum=5, slippage=2, spread_cost=1,
    participation=1, lot=100)
print(result.summary())
result.save("reports/ridge-001")
original = hc.open_result("reports/ridge-001")
replay = hc.reproduce("reports/ridge-001")
diff = hc.compare_reports(original.report, replay.report)
print(diff.summary())
diff.save("reports/replay-check")
```

* `hc.ResearchClient.from_env().snapshot(symbol, benchmark, versions=..., snapshot=..., ident=..., path=...)` 返回带 id 的完整数据包。versions 是两只证券的版本字典，snapshot 为利率曲线快照 ID，ident 是含预热期、事件、披露、曲线及交易日历的整包摘要。省略 versions 会查当前行情，省略 snapshot 不使用曲线。按旧包获取时带上原 versions、snapshot 和 ident。云端在保存网页策略或接收官方报告时归档数据包。仅在本地下载的包要自行留存。内容发生变化且无归档时拒绝替换。
* 日期均含首尾，三段必须按顺序连续且不重叠。训练只用标签在训练期内成熟的样本。模型训练一次，每段单独起算账户资金与调仓周期。训练段为样本内结果。预热不足可能跳过决策，无法展示训练段时检查 trainWarning。
* 收盘发信号，下一交易日开盘才可能成交。目标份额用前一日权益和除权除息后的前收计算，受整手、现金和前一交易日成交量百分比 participation 限制。先卖后买。买卖价格按开盘价加减 slippage 和半个 spread_cost，佣金取最低收费 minimum 元与按成交额计算的 commission 较大值，费率及冲击参数均按基点。权益含应收分红，到账后才可动用，份额按折算事件调整。末日未成交信号不虚拟成交。
* 恢复目录包含 strategy.py、snapshot.json、manifest.json、report.json、daily.csv 和 report.html。清单含版本、代码摘要、参数、样本和模型摘要、日历、完整交易配置。report.json 中的 train、validation、test 各自保存 signals、orders、series、stats，trace 记录逐日因子 x 和累计费用等账本字段。复跑无需网络，使用原生代码时须明确传 allow_native=True。
* 历史复现从 SDK 1.0.0 开始。保存原包、整个私有恢复目录、固定依赖和 WASI 运行时。可用 `python -m pip download -r requirements.lock -d wheels` 缓存本平台依赖。离线重装时在原 Kit 目录用 `PIP_NO_INDEX=1 PIP_FIND_LINKS="$PWD/wheels" sh install.sh /path/to/python-3.14.11-wasi_sdk-24.zip`。保留相同系统架构。也可用 HENGCHUAN_RUNTIME 指向已安装的运行时目录。旧版用独立虚拟环境复现。在线官方报告要求与服务器当前 SDK 和引擎匹配。旧单文件客户端缺少完整快照，无法保证逐日复原。

### A 与 B 怎样选择

| 模式 | 上传与运行 | 云端核对范围 |
|---|---|---|
| A 云端托管 | 上传源码、参数、模型和原报告。需 WASI，train 返回 JSON 字典。模拟实测使用冻结模型，本机可离线 | full，独立执行训练、因子、信号、成交及净值 |
| B 本地执行 | 上传参数、指纹、模型摘要及去掉模型本体和日志的报告。源码、完整模型留在本机。调仓日需 Agent 在线 | ledger，按申报的信号重算因子和账本，无法证明私有训练或信号逻辑。不要在参数里存放秘密 |

```python
import hengchuan as hc
result = hc.open_result("reports/latest")
api = hc.Client.from_env()
saved = api.upload(result, "A")  # 也可选择 "B"
print(saved["id"], saved["digest"])
check = api.verify(saved)
print(check.summary())
check.save("reports/check-" + saved["id"])
client = api.strategy
```

等价命令为 `python examples/local_upload.py A` 或 `python examples/local_upload.py B`，再运行 `python examples/verify_result.py 版本ID`。在「本地策略」查看版本、分段报告及一致性验证。核对前检查 scope、match、days、first 和 counts。comparison.html、comparison.json 与 daily_diff.csv 按分段和日期列出字段、本地值和云端值。factor_diff.csv 和 trade_diff.csv 可单独排查。例如 x[2] 是 FEATURES 的第三项，orders[0].fee 是当日第一笔佣金。缺行标为 <missing>，配置差异可没有日期。份数严格相等，金额绝对容差 1e-8，其余数值 1e-12，日志不参与比较。校验记录独立保存，重复请求返回已有结果。

## 3. 确认、冻结和转模拟实测

核对版本 ID、摘要、交易配置和报告后再执行。以下调用需要相应策略令牌权限。网页策略直接一次运行并展示三段结果，本地版本转模拟实测需明确确认冻结。

```python
client.freeze(saved)  # 包含 id 和 digest 的版本对象
run = client.deploy(saved["id"], request_id="demo-"+saved["id"], action="observe")
print(run["book"], run["id"])
print(client.runs())
print(client.run(run["id"])["decisions"])
```

上传生成独立版本，无原地编辑接口。改参数、训练产物、成本、行情版本、执行模式或源码时请创建新版本。`deploy` 默认按版本的资金和成本新建日线账户。指定 `book=已有账户编号` 则沿用该账户的现金、持仓、成本和整手规则，需证券集合相同，估值日不早于回测结束日，无待成交或挂起事项。云端 `settings.execution` 记录实际账户配置。可在创建时指定百分数 `limit=80, reserve=5, drawdown=10, turnover=200`，依次为单品种上限、现金预留、暂停回撤、换手上限。

```python
# 按需单独执行。每次新操作生成并保存新的请求编号，超时重试沿用原编号。
client.control(run["id"], "pause", request_id="pause-"+run["id"])
# 当同一账户需要切换到另一份已冻结版本时，指定原实测和原账本
# new = client.deploy(other_id, book=run["book"], replace=run["id"],
#                     request_id="switch-"+run["id"], action="observe")
```

状态可选 `observe` 仅记录、`auto` 自动模拟、`pause` 暂停、`stop` 结束本次实测。暂停后用 observe 或 auto 恢复。已安排的次日成交不会因暂停撤销，请在日线账户同步结算后再切换或停止。切换会结束原实测、注销对应 Agent 令牌，保留原版本和实测历史。可用 `client.version(id)["report"]` 读原始回测，`client.run(run_id)` 读单次云端实测的初始权益、每日净值 series、当日 orders 和 decisions。实测使用后续更新的行情，每个决策留存当时的数据版本。既有持仓与本地成交假设会造成两个结果不同。

也可以执行 `python examples/hosted.py 版本ID 已核对的摘要`，仅在核对一致后冻结并创建观察实测。

## 4. 运行 B 模式 Agent

先创建 B 版本并冻结，创建观察实测，从令牌管理选择对应的实测签发 hca_。在同一个私有工作目录设置 URL、hc_、hca_、RUN、VERSION，Agent 无需 hcs_。运行前核对本地代码、参数及模型指纹。原生模式下 Agent 也会执行本机代码。

```sh
python examples/local_agent.py --once --folder reports/latest
python examples/local_agent.py --folder reports/latest
```

* `Agent.from_env().task()` 拉取任务。无到期任务返回 None。交易日上海时间 15:00 后、下一交易日 09:15 截止前，确认行情完整且账户已同步才处理。任务含 day、next、versions、snapshot、portfolio、task_id、版本及三个指纹。决策时只读取截至 day 的数据，按任务的 versions 请求行情。
* `agent.submit(task, weights, code=code_bytes, model=model_bytes, parameters=params)` 校验本地指纹后只发送任务标识、日期、版本、指纹及目标。代码与模型传 bytes，参数传字典。使用与 signals.target 相同的权重规则。
* `agent.run_once(decide, code=..., model=..., parameters=..., outbox=path)` 执行一轮。`decide(task)` 返回目标权重或 None。`agent.serve(decide, interval=60, ...)` 常驻轮询，网络异常、限流或服务器临时异常时重试。可由本机进程管理器在开机后重新启动。一个实测只启动一个进程，使用独立、私有、持久的 outbox 路径。
* Agent 发送前先写待发文件，响应丢失或进程重启会先重发原决定。相同实测、同日、同内容返回原回执。不同内容、过期任务或账户状态变化返回 409，冲突文件改名为 .rejected 供检查。过时信号不补单。401 或 403 需检查令牌和授权。停止或切换后旧 Agent 不可继续用。
* 云端同一账户同一信号日只记录一次。先观察后启用不会补单。自动模拟按既有账本在下一交易日开盘模拟成交，扣除佣金与价差滑点，受现金、整手和成交量限制，跟踪分红与应收。未收到信号时不会自行猜测交易意图。每日更新依赖服务器 ETF 行情维护。

## 5. HTTP 参考

基础路径 `/api/local/v1`。公网必须使用 HTTPS，仅 localhost 等回环地址允许 HTTP。SDK 自动发送 `Authorization: Bearer <token>`。写操作还需 `X-Bond-Desk: 1`，POST 使用 application/json，要求 Content-Length，最大 8 MiB。不要通过 URL 传递密钥。

| 方法与路径 | 所需授权 | 请求及结果 |
|---|---|---|
| GET /versions 或 /versions/{id} | read | 版本列表或完整版本，含 manifest、digest 和原始 report |
| POST /versions | upload | request_id、manifest、report，返回 id、project、number、digest |
| POST /versions/{id}/freeze | freeze | digest，与服务器保存的摘要一致才能确认。重复确认安全 |
| POST /versions/{id}/verify | read + upload | 发起逐日复核，空 JSON 对象，返回 scope、match、days、first、counts、differences |
| GET /versions/{id}/verification | read | 读取当前版本的复核记录 |
| GET /tokens/overview、POST /tokens/rotate | 网页登录会话 | 查看三类授权，或用 kind 和 id 轮换 |
| GET /runs 或 /runs/{id} | read | 本人实测列表或独立实测明细 |
| POST /runs | deploy | request_id、version，可选 action、book、replace 和风险参数 |
| POST /runs/{id}/state | deploy | request_id、action |
| GET /runs/{id}/task | 绑定该实测的 Agent | 当前任务或 null |
| POST /runs/{id}/signals | 绑定该实测的 Agent | task_id、day、version、code_sha256、params_sha256、model_sha256、weights，返回云端决策回执 |
| GET /tokens、POST /tokens、DELETE /tokens/{id} | 网页登录会话 | 列出、创建或撤销本人令牌。创建传 label、days（1–365）以及 scopes 数组或单一 run，两者互斥 |

request_id 是本人所有上传、部署和控制操作共用的幂等键，8–100 位英文字母、数字、下划线或短横线。重试应使用同一编号和完全一致的请求体。重复编号且内容不同会返回 409。信号以实测和决策日去重，任务随账户、计划或行情变化而失效。HTTP 422 表示参数不合规，429 表示配额或资源限制，503 表示所需执行环境不可用。令牌授权不能代替管理员授予的工作区权限。
