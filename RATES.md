# 衡川利率与信用债

## 从一个数字看到历史

在「行情 → 利率」选择中国、美国或中美对比。切换市场沿用当前栏目。旧快照仍保留采集时的原始历史，首次使用新增指数要同步一轮。

- **中国 → 信用债**。例如点 AAA × 1 年，查看利差、到期收益率、1 / 5 / 21 期变化或历史分位。可在详情里更换评级、期限、国债或国开债基准，继续切换日期范围。下方「多曲线对比」可同时看四条收益率曲线，双曲线模式用第一条减第二条。原有评级间利差和矩阵导出仍在。暂无 AA+、AA−、A+ 曲线时保留空位。
- **美国 → 信用债**。选择「按评级」或「按期限」，再选 OAS 或有效收益率。评级指数跨多个期限，期限指数覆盖投资级不同评级。没有把两种指数拼成美国 AAA × 1 年等交叉报价。OAS 已考虑嵌入期权，不能用指数收益率减某条国债收益率来替代。
- **两国市场**。概览的国债期限都可点击。原有曲线、K 线、货基、基准利率和境内 ETF 保留。美国收益率曲线页增加 TIPS，货币市场含 SOFR、EFFR 和联邦基金目标区间。中国含 DR007、R007、Shibor、LPR 和 7 天逆回购。美国债券 ETF 美元收盘价仅供观察，不含分红再投资，不接入境内 ETF 成交。
- **中美对比**。同期限美债减中债默认单位为 bp。详情同时显示两边收益率。联动图可选长短期限、人民币和美元货基，按同日联动 USD/CNY、期限利差和货基利差。下方另有各国 10 年减 2 年、政策利率、货基收益及信用分位。信用分位分别在本国样本上计算，名称相同的评级不代表风险等同。
- **数据目录**可核对数据源、最近日期、校验状态、来源文件哈希、同组缺日和备源信息，查看或导出快照原始观测。图表导出为当前显示区间的指标，包含选中的对比曲线。

### 口径

收益率为百分数，利差为两笔同日收益率之差乘 100。例如 2.1234% − 1.6801% 为 44.33 bp。中国矩阵默认取所有可用评级和基准的共同观测日。「最新可用」逐评级和基准取交集。各期限变化以对应序列实际观测数回看，样本不足时留空。美国 OAS 按来源值直接展示为 bp，有效收益率以 % 展示，其变化量以 bp 展示。

滚动分位为不高于当日值的观测数除以有效观测数，乘以 100。窗口为距观察日 1、3 或 5 个日历年前的次日至观察日，闰日向月末对齐。先计算完整历史再裁剪显示区间。分位线采用最近秩，区间标准差按总体计算。历史不满所选年限时仅使用已取得的样本。货基利差可使用当日七日年化或完整七日万份收益复算值，不使用插值。跨市场只对齐观测日，收盘时间、假期、披露时间仍有差异。收益率图仅供事后分析，交易研究要自行按可得时间滞后。

## 部署和来源检查

1. 公网部署 `BOND_PUBLIC=1` 时默认关闭 ICE 指数。先确认有权在你的服务中展示、导出和向所选模型提供数据，然后在服务环境（systemd 通常是 `/etc/hengchuan.env`）配置 `BOND_ICE_ENABLED=1` 并重启。私有本地默认启用，可显式设为 0。关闭时历史快照的读取、研究 API 和智能体也会隐藏这些指数。不会清除已有数据库记录和之前已下载的文件。
2. 可在项目根目录、使用同样的服务环境运行 `.venv/bin/python -m server.rate_data`。命令逐条检查可达性、样本范围、来源、单位、同组空缺和交叉核对次数，不写库、不运行交易。检查结果依网络、使用授权和来源当日情况变化。交叉核对次数为 0 表示未取得重合样本。
3. 在「管理后台 → 自动维护」启用「每日同步多市场快照」，点「保存并立即执行」。完成后浏览器读取最新快照。自动维护沿用原有调度。缺数会标出不可用或保留上次快照中的同一序列，下次同步再次尝试。整批原有市场来源失败时，新增序列不会单独推动旧模拟账本。
4. 若直连受限，可以在服务的项目根目录下放 `data/rates/<代码>.csv`，一份文件对应一个代码，UTF-8、最多 6 MB，表头第二列必须是该代码。使用**最终展示单位**。例如下列演示文件 `data/rates/BAMLC1A0C13Y.csv` 中 52 表示 52 bp。不要把 FRED 原始百分点 CSV 直接放入这个目录。授权文件优先，存在时该序列不访问网络，移走后恢复网络获取。文件中已有日期按新值覆盖，旧快照保持不变。开启 ICE 的要求对文件同样适用。

```csv
date,BAMLC1A0C13Y
2025-01-02,52
2025-01-03,53
```

### 来源与故障处理

- [ICE BofA via FRED](https://fred.stlouisfed.org/series/BAMLC0A0CM) 的 OAS CSV 从百分点乘 100 转为 bp，EY 保留百分数。直连失败时部分评级可从 [credit-tape](https://github.com/as1mplify/credit-tape) 取同一指数的副本，四个指数还通过 [corporate-credit-spreads-monitor](https://github.com/cassem96-arch/corporate-credit-spreads-monitor) 对照。副本有滚动历史限制，缓存在后续快照中累积。多份副本同源，不能代替独立定价验证。请遵守各系列授权和 [FRED 使用条款](https://fred.stlouisfed.org/legal/)。
- [美国财政部](https://home.treasury.gov/resource-center/data-chart-center/interest-rates) 实际利率和 [纽约联储](https://www.newyorkfed.org/markets/reference-rates) SOFR、EFFR 可使用 bondelier 副本。联邦基金目标区间来自 FRED。R007 由同日 DR007 与 R007−DR007 基点差复算。各代码的完整源地址和读取规则见 [server/rate_data.py](server/rate_data.py)。
- 保留 2020 年以来可取得的观测。网络批次至少十条，校验代码、单位、日期、重复、范围、重合历史和末日。较新批次优先，同日优先直连。网络批次日期倒退或重合历史丢失超过 5% 时拒绝该批次。若候选公开副本与另一来源冲突则回退缓存，直连冲突会提示核对。最新批次的摘要只对应下载文件，合并历史由快照号标识。
- 日度序列逾 6 个自然日、月度 LPR 逾 35 天提示过期。同组日期空缺仅供复查，休市、发布时间和指数日历均可能造成差别。不使用其他评级、期限或零替代。验证范围见 [数据质量记录](DATA_QUALITY.md)。

## 研究 API

使用令牌管理的只读 `hc` 令牌和现有官方 SDK。设置 `HENGCHUAN_URL`、`HENGCHUAN_TOKEN` 后运行 [示例](examples/rates.py)。在项目根目录执行 `python -m examples.rates` 列目录，传入 `--snapshot 12 --code US_CN_10Y_BP --start 2025-01-01 --end 2025-12-31` 读取指定快照和含首尾的日期区间，快照号按实际替换。

```python
from hengchuan import ResearchClient

client = ResearchClient.from_env()
snapshot = client.datasets()["snapshots"][0]["id"]
data = client.curves(snapshot, start="2025-01-01", end="2025-12-31")
rates = data["rates"]
for key in ["CN_AAA_1Y_BP", "US_CN_10Y_BP", "BAMLC0A1CAAA"]:
    print(key, rates["catalog"].get(key), len(rates["series"].get(key, {})))
```

`GET /api/research/v1/curves` 保留原 `rows`，追加 `snapshot`、`rates.catalog` 和 `rates.series`。数值按代码、日期组织。日期为观测日。快照可包含事后修订。新增序列不改变官方回测引擎的锁定数据或因子字典。

| 类别 | 示例代码 |
| --- | --- |
| 中国国债、美国国债、国开债 | CN_GOV_10Y、US_GOV_10Y、CDB_10Y |
| 同期限美减中、各国 10 年减 2 年 | US_CN_10Y_BP、CN_10Y_2Y_BP、US_10Y_2Y_BP |
| 中国企业债收益率、对国债或国开债利差 | CN_AAA_1Y、CN_AAA_1Y_BP、CN_AAA_1Y_CDB_BP |
| 公司债 OAS 或在代码末尾加 EY 取有效收益率 | BAMLC0A1CAAA、BAMLC0A1CAAAEY、BAMLC1A0C13Y |
| 其他 | TIPS10、EFFR、SOFR、POLICY_USD、POLICY_CNY、USD_CNY、DR007、LPR1Y |
