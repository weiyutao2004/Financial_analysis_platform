# 衡川研究 · 本地 Python SDK 0.18

在个人电脑、IDE 或 Notebook 中运行研究和回测，上传一份完整报告后从「策略研究 → 本地策略」查看。选择 A 时，由平台在 WASI 沙箱执行个人策略。选择 B 时，模型和代码留在本机，Agent 只提交当日目标。两种方式共用 ETF 日线模拟账户，无真实交易或券商接口。

## 1. 第一次使用

1. 管理员在「ETF 数据维护」维护债券 ETF 日线，并在「策略授权」为个人账户开启本地策略和仅观察。自动模拟需要单独授权。A 另需服务器安装 WASI 并授予 Python 执行权限，B 不依赖 WASI。
2. 在「策略研究 → 本地策略」下载「Python SDK 与示例」并解压，在解压目录创建虚拟环境。模块就是包内的 `hengchuan.py`，直接放在工程的导入路径即可。示例兼容 Python 3.10+。
3. 在研究数据 API 页面创建只读令牌用于下载行情。在「本地策略 → 策略令牌」创建写入令牌，上传示例只需 `upload`，查看版本需 `read`。建议在网页核对后再冻结、部署。通过 API 操作时额外勾选 `freeze`、`deploy`。令牌只显示一次，默认有效期 30 天。过期或撤销后重新签发。不要粘贴给 AI，也不要提交到代码库。

以下命令适合 Bash。Windows 可用 `py -m venv .venv` 和 `.venv\Scripts\Activate.ps1`，通过 IDE 私有运行配置设置同名环境变量。

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install httpx
export HENGCHUAN_URL=https://your-server.example
read -rs -p "Research token " HENGCHUAN_TOKEN && export HENGCHUAN_TOKEN
read -rs -p "Strategy token " HENGCHUAN_STRATEGY_TOKEN && export HENGCHUAN_STRATEGY_TOKEN

python examples/local_upload.py A
python examples/local_upload.py A --upload
python examples/local_upload.py B --upload
```

第一条只计算。后两条按同名项目分别上传新版本。示例使用 511090、511360，可用 `--symbol` 和 `--benchmark` 更换。要求最近至少 16 个共同交易日无缺口、待核事件、分红和折算。取最近至多 60 日，前 10 日拟合五日动量阈值，以后按收盘信号、下日开盘成交、100 份整手计算，费用设为零，未限制成交量。此例用于演示接入流程。实际策略应处理停牌、分红、流动性、披露滞后和交易成本，并保存完整训练区间和成交假设。

## 2. 获取数据与上传自己的回测

```python
from hengchuan import ResearchClient, StrategyClient, fingerprint

data = ResearchClient.from_env()
catalog = data.datasets()
print({k: v["version"] for k, v in catalog["quotes"].items()})
code = "511090"
bars = data.bars(code, catalog["quotes"][code]["version"])
print(bars["rows"][-1], bars["gaps"])
```

`datasets()` 返回服务器已维护的行情版本与快照。`bars(code, version, start=None, end=None)` 返回日线，`d` 为日期，`o/h/l/c` 为原始价格，`total` 为含息序列。`factors()` 读取因子定义。`curves(snapshot, start=None, end=None)` 读取快照曲线、利差及离岸汇率。`archive(code, start=None, end=None)` 读取可选的历史复权档案。日期为含两端的 YYYY-MM-DD。按决策日传 `end`，逐日核对披露日期与缺口。详细字段见网页可下载的《Python 策略与研究数据 API》。研究令牌只读公共研究数据。

在解压目录中运行下面的示例。接入已有引擎时，请替换 `prepare` 的返回值。B 模式启动示例 Agent 前请使用第一节的命令保存配套文件。

```python
import sys
sys.path.insert(0, "examples")
from local_upload import prepare
from hengchuan import StrategyClient, fingerprint

manifest, report, model_bytes = prepare("A", "511090", "511360")
client = StrategyClient.from_env()
version = client.upload(manifest, report, request_id=fingerprint([manifest, report]))
print(version["id"], version["number"], version["digest"])
saved = client.version(version["id"])
assert saved["report"] == report
print(client.versions())
```

### manifest 字段

| 字段 | 类型与约定 |
|---|---|
| project, mode | 项目名 1–80 字。同一用户同名归入一个项目。模式为 A 或 B |
| versions, snapshot | 代码字符串到平台行情整数版本的字典，1–8 只。可选的利率快照编号为正整数。上传时需能在平台读取 |
| symbol, benchmark | 标的及基准代码，都须在 versions 中。A 使用两只不同的 ETF |
| start, end, capital | 整份报告覆盖的起止日，人民币初始本金 1000 至 100 亿 |
| every | 调仓间隔 1–250 个交易日，1 表示每日。A 必须匹配代码的 EVERY |
| costs | 包含 commission 单边佣金 bp、minimum 最低佣金元、slippage 单边滑点 bp、spreadCost 双边价差 bp、participation 成交参与率百分数、lot 每手份额。1 bp 为万分之一 |
| parameters | 自定 JSON 字典。参数指纹由 `fingerprint(parameters)` 计算，键排序，区分整数与浮点 |
| code_sha256 | `fingerprint(path.read_bytes())`，64 位小写十六进制。保留实际换行符和 UTF-8 编码 |
| A 的 source, model | UTF-8 源码文本，最多 32768 个字符。model 为训练结果 JSON 字典，供 ctx.model 使用，参数通过 ctx.params 读取。无训练模型可用空字典。禁止 pickle 等任意反序列化 |
| B 的 model | 只传模型元数据，如 `{"format":"onnx","sha256":fingerprint(model_bytes)}`。无模型可用空字节的指纹。禁止传 source。不要将源码、凭证或模型文件放进报告和自定义字段 |

A 可参考 `examples/hosted.py`。沙箱只运行受限 Python，支持网页策略的 `on_close(ctx)`、`ctx.history` 和声明的因子。冻结时校验源码指纹和配置，实测使用上传的模型，不再训练。依赖本地第三方库、GPU 或任意二进制模型时用 B。B 中自行选择用来复现决策的代码文件或固定打包产物，上传和运行要计算同一份字节的摘要。服务端可以比对声明，无法证明本机确实执行了指定算法。

### report 字段

| 字段 | 内容 |
|---|---|
| stats | 非空绩效字典。gain 为区间收益小数，dd 为最大回撤小数，sharpe 为夏普比率 |
| series | 非空每日净值数组，每日一条。`{"d":"2025-06-03","nav":100200,"cash":50200,"benchmark":100100}`。nav 和可选的 benchmark 均为人民币资产额 |
| signals | `{"d":"2025-06-03","target":{"511090":0.5}}`。权重是小数，多头，合计最多 1。空字典表示清仓，null 表示跳过。无信号传空数组 |
| orders | `{"signal":"2025-06-03","d":"2025-06-04","code":"511090","qty":100,"open":100,"price":100.01,"fee":1,"impact":1}`。卖出数量为负，费用和冲击为元。无成交传空数组 |

三组记录按 d 升序，日期在回测区间内。可附加持仓、模型指标、日志、分段表现及成交假设等 JSON 字段，不允许 NaN、Infinity。平台保留用户上传的原始 JSON 内容，不会用平台的撮合规则改写报告。冻结摘要覆盖清单和报告。用户报告没有经过云端复算或审计。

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

## 4. 运行 B 模式 Agent

先用 `python examples/local_upload.py B --upload`，然后在网页冻结 B 版本，创建实测，选择该实测的「Agent 令牌」。在原解压目录使用下列命令，保留 HENGCHUAN_URL 和下载行情所需的 HENGCHUAN_TOKEN。Agent 本身不需要策略写入令牌。

```sh
unset HENGCHUAN_STRATEGY_TOKEN
export HENGCHUAN_VERSION=替换为上传返回的版本id
export HENGCHUAN_RUN=替换为实测id
read -rs -p "Agent token " HENGCHUAN_AGENT_TOKEN && export HENGCHUAN_AGENT_TOKEN
python examples/local_agent.py
```

上传示例会在当前目录的版本 ID 文件夹中保存 model.json、params.json、symbol.txt。示例通过 `examples/hosted.py` 内的同一决策函数计算目标。务必保留该版本的代码和模型。可在本机用任意依赖替换决策逻辑，修改后重新上传版本。请勿把包含凭证的运行配置、待发送文件和训练文件放入公开目录。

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
| GET /runs 或 /runs/{id} | read | 本人实测列表或独立实测明细 |
| POST /runs | deploy | request_id、version，可选 action、book、replace 和风险参数 |
| POST /runs/{id}/state | deploy | request_id、action |
| GET /runs/{id}/task | 绑定该实测的 Agent | 当前任务或 null |
| POST /runs/{id}/signals | 绑定该实测的 Agent | task_id、day、version、code_sha256、params_sha256、model_sha256、weights，返回云端决策回执 |
| GET /tokens、POST /tokens、DELETE /tokens/{id} | 网页登录会话 | 列出、创建或撤销本人令牌。创建传 label、days（1–365）以及 scopes 数组或单一 run，两者互斥 |

request_id 是本人所有上传、部署和控制操作共用的幂等键，8–100 位英文字母、数字、下划线或短横线。重试应使用同一编号和完全一致的请求体。重复编号且内容不同会返回 409。信号以实测和决策日去重，任务随账户、计划或行情变化而失效。HTTP 422 表示参数不合规，429 表示配额或资源限制，503 表示所需执行环境不可用。令牌授权不能代替管理员授予的工作区权限。
