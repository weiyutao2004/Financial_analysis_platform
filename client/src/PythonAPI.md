# 衡川 Python 策略与研究数据 API

适用版本 **v0.20.0** · 适合直接交给编程 AI

## 给生成策略的 AI

网页与官方 SDK 的策略文件使用第 1 至 5 节的同一接口。策略只实现顶层声明、可选 train(ctx) 及 on_close(ctx)。本地调用脚本另存为独立文件，负责读取 .env、下载快照和调用第 6 节的回测入口。上传报告、离线复现、冻结和 Agent 见「策略研究 → Python SDK」下载包中的 README.md。

可直接复制这段要求给 AI：

> 请按本文的网页 Python 规范生成一段可直接运行的策略代码，使用用户在网页选定的标的和基准。请先检查所需字段、披露日期、滞后、缺失值及收益单位。如果策略依赖未开放的数据或模型，请说明缺口，不要编造函数、导入第三方库或伪造数据。单独说明假设、网页所需设置及如何读日志。训练只使用已成熟的训练标签。不要向我索取密钥或访问令牌。

| 数据或操作 | 网页策略 | 本地 IDE / Notebook |
|---|---|---|
| 证券范围 | 页面设定的两只不同的境内债券 ETF，分别作为标的和基准 | 可逐只读取服务器已维护且有版本的 ETF |
| 行情 | 调仓时最多 60 个交易日的受限日线字段 | 指定版本和日期的日线明细，含可选披露字段 |
| 利率与跨市场 | 上一交易日及此前的快照曲线、声明的滞后因子 | 指定快照和日期的曲线 |
| 因子 | 声明后按时点计算，当前目录有 39 项 | 可下载定义，官方 SDK 按相同规则逐日计算 |
| 训练和回测 | 平台交付训练矩阵及标签，平台执行回测 | 同一引擎离线训练及回测，策略管理需独立授权 |
| 账户 | 仅当前策略模拟组合的现金、权益、持仓 | 研究令牌不可读个人账户、策略、令牌或交易 |
| 其他数据 | 两种接口均未开放 OANDA 分钟行情、任意外汇对、货币基金逐日收益、外汇期货合约或盲测记录 | 同左 |

## 1. 网页执行顺序

在页面选择标的、基准、历史版本、利率快照、训练起日、验证起日、测试起日、结束日和成本。选择利率或跨市场因子时请检查快照是否覆盖相关日期。执行受用户权限和服务器 WASI 运行环境控制。

1. 平台读取源文件和顶层配置。提供 `on_close(ctx)`，按需提供 `train(ctx)`。直接使用平台传入的 ctx。不要写 `import hengchuan`、连接服务器或读取本地文件。可用纯 Python 及沙箱支持的标准库子集，不能假设有 pandas、NumPy、scikit-learn 或 LightGBM。
2. 训练期从训练起日开始，到验证起日前一天结束。提供 train 时要求至少 20 条有效且标签已到期的样本。允许使用更早的历史作为特征预热。训练不接收验证和测试标签。
3. 验证期从验证起日到测试起日前一天。样本外评估从测试起日到结束日。点击一次运行后自动完成三区间评估，只拟合一次，分段使用独立沙箱与初始资金。图中按收益率衔接，训练段是在拟合样本上回看的诊断结果。重复尝试相同测试期仍会产生选优偏差。
4. 每段从首个交易日收盘开始按 EVERY 调用。对 T 日做出决策后，最早在下一交易日开盘模拟成交。末日信号不在区间外执行。成交受手续费、价差、整手、资金、成交量和数据质量约束。目标权重不保证能全部成交。
5. 每日计划另需授权。实盘演练为模拟记账，按已发布日线生成信号。每次日常推理可能使用全新进程，不要用全局变量保存跨日状态或拟合结果。

### 策略顶层变量

| 名称 | 默认 | 约束 |
|---|---|---|
| FEATURES | `[("momentum",20,0)]` | 1 至 20 项，每项为 (因子 ID, 交易日窗口, 滞后交易日数)，不得重复相同的三元组 |
| HORIZON | 5 | 标签持有期可选 1、5、10、20 |
| EVERY | 5 | 1 至 250，调仓间隔，和 HORIZON 独立 |
| TARGET | `"excess"` | 可选 return、excess、drawdown、up、outperform |

标签从 T+1 开盘买入，持有 H 个交易日，T+H+1 开盘卖出，计入区间分红和折算。return 是标的含息收益，excess 是标的减基准的含息收益，drawdown 是持有期回撤的最小值。三者均为小数，0.01 表示 1%。up 和 outperform 是是否上涨、是否跑赢基准的 0/1 标签。标签未扣模拟交易成本。训练样本的持有期可重叠。

## 2. 网页与 SDK 策略接口速查

`ctx.params` 是传给 train 和 on_close 的 JSON 参数字典，默认为空。网页策略参数与本地 parameters 保持一致，例如 `ctx.params.get("weight", 0.7)`。

| 成员或方法 | 时点 | 输入与返回 |
|---|---|---|
| `ctx.symbol`、`ctx.benchmark` | 两阶段 | 两只 ETF 的字符串代码，使用页面选择值 |
| `ctx.samples()` | train | 返回 (X, y)，X 为按日期排列的二维列表，列顺序与 FEATURES 相同。y 是一维列表。等价于训练阶段的 ctx.x、ctx.y。无日期列 |
| `ctx.ridge(X, y, alpha=1.0)` | 通常在 train | 标准化岭回归，alpha 必须为正。返回包含 mean、scale、intercept、coef 的字典 |
| `train(ctx)` | 仅训练 | 返回可序列化为 JSON 的模型，例如数字、列表和字符串键字典。不得返回函数、第三方对象或 NaN |
| `ctx.day` | on_close | ISO 格式的决策日 YYYY-MM-DD |
| `ctx.x` | on_close | 当日一维特征向量，可能含 None。没有当日未来标签 |
| `ctx.model` | on_close | train 的返回值。未定义 train 时为 None |
| `ctx.predict(values=None)` | on_close | 默认用当前 ctx.x 和 ctx.model 的岭回归参数预测。可传入等长数值列表。自编其他模型需自己实现预测 |
| `ctx.history(code, count=20, field="c")` | on_close | 返回按时间升序的单字段列表，含 T 日。使用两只代码之一，count 请取 1 至 60。早期长度可能不足，字段或观测不可用时可能为 None |
| `ctx.curve(key, offset=0)` | on_close | offset=0 取前一交易日，1 取前两日，以此类推。最多回看 60 个交易日，缺失返回 None。按精确日期对齐 |
| `ctx.portfolio` | on_close | 字典，cash 现金、nav 账户权益、positions 按代码记录实际持有份数。金额为人民币 |
| `ctx.weights(targets)` | on_close | 原样返回目标权重字典，之后由平台校验。代码限标的与基准，各值 0 至 1，总和不超过 1 |
| `ctx.skip(reason="")` | on_close | 返回 None，可同时记录跳过原因 |
| `print(...)`、`ctx.log(...)` | 两阶段 | 记录文本，建议用短行，参数用空格拼接。成功后在「版本与报告 → 运行日志」查看 |

**持仓语义**　返回 None 或 ctx.skip() 表示不发调仓指令。返回空字典表示试图全部清仓。返回非空字典表示整个组合的目标权重，未列出的代码目标为零，剩余留现金。禁止负数、杠杆和做空。

**日志与资源**　顶层初始化、每次训练、每次调仓分别最多记录前 8 条，每条 250 个字符。每段运行累计最多保留前 100 条，验证和测试的日志分开。超限部分会截断。当前不实时推送，失败时不保证留存出错前的日志。代码上限 32,768 字符，单次沙箱响应含日志与模型最多 64 KiB，累计响应最多 1 MiB，线性内存 192 MiB，单次运行墙钟上限 75 秒。CPU 和指令预算可能更早耗尽。

## 3. 数据与单位

### 3.1 可用于 ctx.history 的 10 个字段

| 字段 | 含义 |
|---|---|
| d | 交易日期字符串 |
| o、h、l、c | 未复权开、高、低、收，元/份 |
| v、a | 成交量（份）、成交额（元） |
| total | 含息财富指数，首期为 100。计算收益时用比值，不能用它当成交价格 |
| dividend | 每旧份现金分红，元 |
| units | 份额折算倍率，通常 1。不同于基金总份额和下表的同名因子 |

历史窗口可用时也能通过 ctx.bars[code] 查看受限行。缺失、待核事件的历史行可能是 None。回测期间缺少关键行情或事件未核，平台可能直接拦截运行。其他日线字段请参考第 6 节，不要在网页策略中直接读取 nav、shares、duration 或 ret。

### 3.2 可用于 ctx.curve 及本地 curves 的字段

| 键 | 含义 |
|---|---|
| G1、G3、G5、G10、G30 | 中国国债 1、3、5、10、30 年 |
| C1、C10 | 国开债 1、10 年 |
| Slope、curve | 国债 10 年减 1 年，及 2 × 5 年减 1 年减 10 年 |
| AAA | 3 年 AAA 企业债收益率，仅曲线可取，未单列为 FEATURES 因子 |
| AAA-G、AA-G | 3 年 AAA、AA 企业债收益率减 3 年国债收益率 |
| US10 | 美国国债 10 年期收益率 |
| FX | 美元兑离岸人民币 USD/CNH，每美元折合的离岸人民币金额 |

收益率水平以百分数表示，2.5 表示 2.5%。利差和斜率以百分点表示，0.25 表示 25 bp。外汇数据的时点与国内收盘时间不同，跨市场研究请考虑实际公布时差。快照可有事后修订，滞后不能完全消除这类偏差。

### 3.3 FEATURES 的全部 39 个因子

表内窗口与最低滞后均以交易日计。可变窗口范围为 1 至 250，vol 和 beta 至少为 2。固定窗口只能填 1。滞后上限 60。平台计算的因子窗口可大于 ctx.history 传回的 60 日。默认窗口只是参考值，声明 FEATURES 仍要写满三元组。

| 因子 ID | 含义 | 单位 | 默认窗口 | 可变 | 最小滞后 | 计算说明 |
|---|---|---|---:|---|---:|---|
| `momentum` | 含息动量 | % | 20 | 是 | 0 | 区间含息指数涨幅 |
| `relative` | 相对动量 | pp | 60 | 是 | 0 | 目标减基准的含息涨幅 |
| `vol` | 年化波动率 | % | 20 | 是 | 0 | 日收益样本标准差 × √250 |
| `ma` | 均线偏离 | % | 20 | 是 | 0 | 含息指数相对尾随均值 |
| `rsi` | 相对强弱 | 0–100 | 14 | 是 | 0 | 窗口内正收益之和除以绝对收益之和，平盘取 50 |
| `atr` | 平均真实波幅 | % | 14 | 是 | 0 | 含息高低价与前收的最大区间，按前收归一化 |
| `turn` | 成交额中位数 | 亿元 | 20 | 是 | 0 | 每日成交额的中位数 |
| `units` | 份额变化 | % | 5 | 是 | 1 | 剔除份额折算后的变动率 |
| `premium` | 折溢价 | % | 1 | 否 | 1 | 同日收盘相对单位净值 |
| `duration` | 披露久期 | 年 | 1 | 否 | 1 | 公告已发布的最近一份修正久期 |
| `convexity` | 披露凸性 | 年² | 1 | 否 | 1 | 按公告日取最近可用值 |
| `ytm` | 披露到期收益率 | % | 1 | 否 | 1 | 按公告日取最近可用值 |
| `beta` | 估计久期 | 年 | 60 | 是 | 1 | 日收益对十年国债变动的尾随斜率取负 |
| `G1` | 1 年国债 | % | 1 | 否 | 1 | 滞后可用观测值 |
| `G1_d` | 1 年国债变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `G3` | 3 年国债 | % | 1 | 否 | 1 | 滞后可用观测值 |
| `G3_d` | 3 年国债变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `G5` | 5 年国债 | % | 1 | 否 | 1 | 滞后可用观测值 |
| `G5_d` | 5 年国债变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `G10` | 10 年国债 | % | 1 | 否 | 1 | 滞后可用观测值 |
| `G10_d` | 10 年国债变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `G30` | 30 年国债 | % | 1 | 否 | 1 | 滞后可用观测值 |
| `G30_d` | 30 年国债变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `C1` | 1 年国开 | % | 1 | 否 | 1 | 滞后可用观测值 |
| `C1_d` | 1 年国开变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `C10` | 10 年国开 | % | 1 | 否 | 1 | 滞后可用观测值 |
| `C10_d` | 10 年国开变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `Slope` | 10Y − 1Y | 百分点 | 1 | 否 | 1 | 滞后可用观测值 |
| `Slope_d` | 10Y − 1Y变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `curve` | 曲率 2×5Y − 1Y − 10Y | 百分点 | 1 | 否 | 1 | 滞后可用观测值 |
| `curve_d` | 曲率 2×5Y − 1Y − 10Y变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `AAA-G` | AAA 利差 | 百分点 | 1 | 否 | 1 | 滞后可用观测值 |
| `AAA-G_d` | AAA 利差变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `AA-G` | AA 利差 | 百分点 | 1 | 否 | 1 | 滞后可用观测值 |
| `AA-G_d` | AA 利差变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `US10` | 10 年美债 | % | 1 | 否 | 1 | 滞后可用观测值 |
| `US10_d` | 10 年美债变动 | bp | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |
| `FX` | 美元兑离岸人民币 | CNH/USD（每美元） | 1 | 否 | 1 | 滞后可用观测值 |
| `FX_d` | 美元兑离岸人民币变动 | % | 5 | 是 | 1 | 与窗口起点之差，汇率取涨跌幅 |

注意区分单位。动量特征 1.2 表示 1.2%，而收益标签 0.012 也表示 1.2%。利率和利差的 _d 因子以 bp 表示，FX_d 以百分数表示。基金份额变化、折溢价和持仓披露需额外数据支持，目录中存在因子不代表每只 ETF 每天都有值。不要擅自把 None 补零。

## 4. 可粘贴的网页示例

### A. 无训练的 20 日动量

```python
EVERY = 5

def on_close(ctx):
    prices = ctx.history(ctx.symbol, 21, "total")
    if len(prices) < 21 or None in prices:
        return ctx.skip("missing prices " + ctx.day)
    change = prices[-1] / prices[0] - 1
    print(ctx.day, "momentum_20", round(change, 6))
    return {ctx.symbol if change > 0 else ctx.benchmark: 0.8}
```

### B. 岭回归与单因子线性回归一起评分

两个模型预测同一持有期的相对收益。组合权重预先固定为 60% 和 40%，用 bp 打印每个预测值。为演示接口，代码未设置交易成本覆盖阈值。权重和阈值应先在训练及验证期研究，避免看测试期再调参。

```python
FEATURES = [("momentum", 20, 0), ("vol", 20, 0)]
HORIZON = 5
EVERY = 5
TARGET = "excess"

def train(ctx):
    X, y = ctx.samples()
    model = ctx.ridge(X, y, alpha=1.0)
    # 第二个模型只用第一个特征做一元线性回归
    xs = [row[0] for row in X]
    xm, ym = sum(xs) / len(xs), sum(y) / len(y)
    den = sum((x - xm) ** 2 for x in xs)
    num = sum((x - xm) * (t - ym) for x, t in zip(xs, y))
    slope = num / den if den > 1e-12 else 0.0
    model["ols"] = [ym - slope * xm, slope]
    print("train_n", len(y))
    return model

def on_close(ctx):
    if None in ctx.x:
        return ctx.skip("missing features " + ctx.day)
    s1 = ctx.predict()
    intercept, slope = ctx.model["ols"]
    s2 = intercept + slope * ctx.x[0]
    score = 0.6 * s1 + 0.4 * s2
    print(ctx.day, "ridge_bp", round(s1 * 10000, 3),
          "ols_bp", round(s2 * 10000, 3),
          "blend_bp", round(score * 10000, 3))
    code = ctx.symbol if score > 0 else ctx.benchmark
    return ctx.weights({code: 0.8})
```

用本地样本 511090 v25 和 511360 v38，训练从 2024-11-28 开始，验证从 2026-01-01 开始，测试为 2026-07-01 至 2026-12-18。以上两例均通过 v0.15.0 的实际 WASI 验证及锁定测试。以下是 B 在该样本的验证日志节选，不代表其他服务器的实时行情或未来表现。

```text
train_n 191
2026-01-05 ridge_bp -1.422 ols_bp -10.091 blend_bp -4.889
```

## 5. 模型选择与回测排查

- 如果需要用多个不同的第三方库训练，可在自己的 IDE 读取数据后自行实现。纯 Python 组合可参考例 B。不同目标或尺度的模型输出应先统一含义。
- 无训练样本时检查共同覆盖期、因子缺失、窗口、滞后、公告以及标签到期。没有成交时检查调仓信号、可用资金、整手和成交量。没有日志时先检查查看的验证或测试阶段、任务状态、是否调用了打印以及截断限制。

## 6. 本地 Python 研究客户端

从「策略研究 → Python SDK」下载服务器匹配的 Kit，使用 CPython 3.12。Linux 或 WSL2 执行 `sh install.sh`，激活 .venv。复制 .env.example 为 .env，在「策略研究 → 令牌管理」申请 hc_。HENGCHUAN_URL 为 HTTPS 站点根地址，HENGCHUAN_TOKEN 为只读令牌。勿将凭证传给 AI。

`import hengchuan as hc` 后，可在本地驱动脚本调用 `hc.backtest(strategy, data, symbol=..., benchmark=..., train=(起,止), validation=(起,止), test=(起,止), parameters={}, runtime="wasi")`。strategy 是策略源文件路径，data 是 snapshot() 原样返回的数据包或其文件路径。区间均含首尾且连续。支持 capital、commission、minimum、slippage、spread_cost、participation 和 lot。返回对象提供 summary()、save(folder) 和 report 属性。完整脚本见 examples/run_backtest.py。上传使用独立 hcs_，本地信号需绑定的 hca_。

### 6.1 ResearchClient 数据方法

| 方法 | 作用与返回 |
|---|---|
| ResearchClient(url, token) | 显式传入服务根地址和令牌，返回客户端 |
| ResearchClient.from_env() | 从以上两个环境变量创建客户端 |
| datasets() | 返回 catalog 产品目录、quotes 已入库版本及覆盖范围、snapshots 快照列表、extended 可选档案，以及 stamp、last、today、errors、notes 等状态 |
| snapshot(symbol, benchmark, *, versions=None, snapshot=None, ident=None, path=None) | 下载并校验含预热日历、事件及曲线的数据包。固定历史输入需传原始版本字典、曲线快照和整包摘要，可选保存路径 |
| factors() | 返回因子定义列表。字段有 id、name、group、unit、window、delay、adjustable、description |
| bars(code, version, start=None, end=None) | 返回 code、version、publication、rows 日线列表和 gaps 缺日列表 |
| curves(snapshot, start=None, end=None) | 返回 asof 和 rows。rows 为日期到曲线字段字典的映射 |
| archive(code, start=None, end=None) | 返回日期到旧复权行的字典，依赖管理员另行导入，缺少时返回 HTTP 404。仅用于研究、训练，不能当真实成交行情 |

日期以 YYYY-MM-DD 传入，起止日均包含。使用字符串代码，版本号及快照 ID 为整数。原生 HTTP 请求为 GET /api/research/v1/ 加方法名，请求头格式为 `Authorization: Bearer <TOKEN>`。另有 GET /api/research/v1/openapi.json 可下载接口定义。HTTP bars 还支持 as_of 参数，当前单文件客户端的 bars 方法没有该关键字，需通过 end 截断或使用原生 HTTP。OpenAPI 中包含部分站内会话接口，外部研究令牌只允许本节五个数据 GET 和 OpenAPI。

本地 bars 除第 3 节的日线字段外，还可含 f 供应商复权比例、adj 平台复权因子、ret 日含息收益小数、flags 核验标记、pay 到账日、nav 单位净值、shares 总份额、index_tr 跟踪指数全收益点位、flow 估计净申购金额、tracking 年化跟踪误差以及 published 公告日、duration、convexity、ytm、rating、sector 等。可选字段会缺失。注意按每个决策日核对 published，查询期末可见不等于早期已知。历史档案的 total 使用来源复权价，proxy=True，切勿当作原始交易价格拼接。

### 6.2 本地获取实际数据清单及版本的示例

```python
from hengchuan import ResearchClient

lab = ResearchClient.from_env()
data = lab.datasets()
for code, meta in sorted(data["quotes"].items()):
    print(code, data["catalog"][code]["name"], meta["version"],
          meta["first"], meta["last"], meta["count"])

print([f["id"] for f in lab.factors()])
code = "511090"
if code in data["quotes"]:
    ver = data["quotes"][code]["version"]
    day_bars = lab.bars(code, ver)
    print("last", day_bars["rows"][-1])
    print("gaps", day_bars["gaps"][:10])

if data["snapshots"]:
    snap = data["snapshots"][0]["id"]
    rates = lab.curves(snap)["rows"]
    print("keys", sorted({k for row in rates.values() for k in row}))

if code in data["extended"]:
    print("archive rows", len(lab.archive(code)))
```

异常时检查服务地址、令牌有效期、是否有权限、代码和版本是否匹配、是否已导入档案及日期是否倒置。客户端使用 httpx，非成功状态会抛出 HTTPStatusError。保存研究结果时同时保存版本号、快照 ID、日期段、手续费、延迟和代码版本。
