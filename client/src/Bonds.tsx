import { useState } from "react";
import { Calculator, FileUp, Plus, Search, Trash2 } from "lucide-react";
import {
  api,
  download,
  fmt,
  names,
  signed,
  tone,
  useAnalysis,
  Chart,
  Export,
  Field,
  Panel,
  Metrics,
  type Book,
  type Instrument,
  type Market,
  type Quote,
  type Risk,
} from "./common";

const columns = [
  "code",
  "market",
  "settle",
  "maturity",
  "coupon",
  "frequency",
  "ytm",
  "clean",
  "face",
  "source",
] as const;
const initial: Instrument = {
  code: "示例固息债",
  market: "cn",
  settle: "2026-01-15",
  maturity: "2031-06-15",
  coupon: 2,
  frequency: 1,
  ytm: 1.8,
  face: 1000000,
};
const marketOptions = (
  <>
    <option value="cn">中国国债</option>
    <option value="cdb">国开债</option>
    <option value="us">美国国债</option>
  </>
);
type Props = {
  m: Market;
  book: Book;
  save: (b: Instrument[]) => Promise<boolean>;
  notify: (s: string) => void;
  edit: (b: Instrument) => void;
};
export function instrument(q: Quote): Instrument {
  const { code, market, settle, maturity, coupon, frequency, ytm, face } = q;
  return {
    code,
    source: q.source,
    market,
    settle,
    maturity,
    coupon,
    frequency,
    ytm,
    face,
  };
}
export function Flows({ cash }: { cash: Record<string, number> }) {
  const rows = Object.entries(cash).sort();
  return (
    <div className="scroll flows">
      <table>
        <thead>
          <tr>
            <th>支付日期</th>
            <th>本息合计</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([d, n]) => (
            <tr key={d}>
              <td>{d}</td>
              <td>{fmt(n, 4)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export function Library({ m, book, save, notify, edit }: Props) {
  const [search, setSearch] = useState("");
  const [sector, setSector] = useState("");
  const [maxTerm, setTerm] = useState("100");
  const [preview, setPreview] = useState<Instrument[]>();
  const [sort, setSort] = useState<"years" | "ytm" | "duration">("years");
  const [desc, setDesc] = useState(false);
  const risk = useAnalysis<Risk>("risk", book);
  const rows = [
    ...(risk.value?.rows || []),
    ...m.models.filter((r) => !book.bonds.some((b) => b.code === r.code)),
  ]
    .filter(
      (b) =>
        (!sector || b.market === sector) &&
        b.code.toLowerCase().includes(search.toLowerCase()) &&
        b.years <= +maxTerm + 0.01,
    )
    .sort((a, b) => (a[sort] - b[sort]) * (desc ? -1 : 1));
  async function load(file: File) {
    try {
      const result = await api<Book>("import", file);
      setPreview(result.bonds);
    } catch (e) {
      notify((e as Error).message);
    }
  }
  const th = (k: typeof sort, s: string) => (
    <th>
      <button
        className="text"
        onClick={() => {
          setDesc(sort === k ? !desc : false);
          setSort(k);
        }}
      >
        {s} {sort === k ? (desc ? "↓" : "↑") : "↕"}
      </button>
    </th>
  );
  return (
    <>
      <div className="toolbar">
        <div className="tools">
          <div className="search">
            <Search size={15} />
            <input
              placeholder="搜索债券代码"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <select value={sector} onChange={(e) => setSector(e.target.value)}>
            <option value="">全部品种</option>
            {marketOptions}
          </select>
          <select value={maxTerm} onChange={(e) => setTerm(e.target.value)}>
            <option value="100">全部期限</option>
            {[1, 3, 5, 10, 30].map((t) => (
              <option value={t} key={t}>
                {t} 年以内
              </option>
            ))}
          </select>
        </div>
        <div className="tools">
          <button
            onClick={() =>
              download("固息债模板", [
                [...columns],
                columns.map((k) => initial[k]),
              ])
            }
          >
            下载模板
          </button>
          <label className="button">
            <FileUp size={15} />
            导入 CSV / XLSX
            <input
              hidden
              type="file"
              accept=".csv,.xlsx"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) load(f);
                e.target.value = "";
              }}
            />
          </label>
          <button className="primary" onClick={() => edit({ ...initial })}>
            <Plus size={15} />
            新增债券
          </button>
        </div>
      </div>
      {preview && (
        <Panel
          title={"导入预览 · " + preview.length + " 只"}
          actions={
            <>
              <button onClick={() => setPreview(undefined)}>取消</button>
              <button
                className="primary"
                onClick={async () => {
                  const codes = new Set(preview.map((b) => b.code));
                  if (
                    await save([
                      ...book.bonds.filter((b) => !codes.has(b.code)),
                      ...preview,
                    ])
                  )
                    setPreview(undefined);
                }}
              >
                合并并保存
              </button>
            </>
          }
        >
          <p>
            将更新{" "}
            {
              preview.filter((b) => book.bonds.some((x) => x.code === b.code))
                .length
            }{" "}
            个同码记录，面额大于 0 的记录计入组合。持仓结算日须一致。
          </p>
          <div className="scroll flows">
            <table>
              <tbody>
                {preview.map((b) => (
                  <tr key={b.code}>
                    <td>{b.code}</td>
                    <td>{b.settle}</td>
                    <td>{names[b.market]}</td>
                    <td>面额 {fmt(b.face)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
      <Panel
        title={"债券列表 · " + rows.length}
        actions={
          <Export
            onClick={() =>
              download("债券列表", [
                [...columns],
                ...rows.map((q) => columns.map((k) => instrument(q)[k])),
              ])
            }
          />
        }
      >
        <p>
          模型券按基准曲线构造，票息取最接近的 0.25
          个百分点，用于估值演练。自存券固定使用录入时的价格或收益率。DV01
          按每百万面额显示。
        </p>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>代码</th>
                <th>类型</th>
                <th>结算日</th>
                {th("years", "剩余年限")}
                <th>票息 %</th>
                {th("ytm", "收益率 %")}
                <th>净价</th>
                {th("duration", "修正久期")}
                <th>DV01</th>
                <th>分析</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const owned = book.bonds.find((b) => b.code === row.code);
                const open = () =>
                  edit(owned || { ...instrument(row), face: 1000000 });
                return (
                  <tr key={row.code}>
                    <td>
                      <button className="text" onClick={open}>
                        {row.code}
                      </button>
                    </td>
                    <td>
                      <span className={"tag " + (owned ? "" : "neutral")}>
                        {owned
                          ? owned.source === "model"
                            ? "模型 · 自存"
                            : owned.source === "file"
                              ? "导入"
                              : "手录"
                          : "模型"}
                      </span>
                    </td>
                    <td>{row.settle}</td>
                    <td>{fmt(row.years)}</td>
                    <td>{fmt(row.coupon, 3)}</td>
                    <td>{fmt(row.ytm, 4)}</td>
                    <td>{fmt(row.clean, 4)}</td>
                    <td>{fmt(row.duration)}</td>
                    <td>{fmt(row.dv01)}</td>
                    <td>
                      <button className="text" onClick={open}>
                        <Calculator size={14} />
                        定价
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!rows.length && <p>没有匹配的债券</p>}
      </Panel>
    </>
  );
}

function Benchmark({ q, m }: { q: Quote; m: Market }) {
  const base = q.market === "us" ? "us" : "cn";
  const series = m.series[base];
  const date = Object.keys(series)
    .filter((d) => d <= q.settle)
    .sort()
    .at(-1);
  const t = q.years;
  if (
    !date ||
    t < 0.995 ||
    t > 30.005 ||
    Date.parse(q.settle) - Date.parse(date) > 5 * 86400000
  )
    return <p>同期限基准缺失或过旧，暂停计算利差。</p>;
  const i = Math.max(
    1,
    m.tenors.findIndex((n) => n >= Math.min(t, 30)),
  );
  const yields = series[date];
  const weight =
    (Math.max(1, Math.min(30, t)) - m.tenors[i - 1]) /
    (m.tenors[i] - m.tenors[i - 1]);
  const benchmark = yields[i - 1] + (yields[i] - yields[i - 1]) * weight;
  return (
    <p>
      {date} · {names[base]}同期限线性插值 {fmt(benchmark, 4)}%，参考利差{" "}
      <b>{signed((q.ytm - benchmark) * 100)} bp</b>。
      {q.market === "us" ? "基准为平价曲线。" : ""}
    </p>
  );
}
export function Pricing({
  book,
  save,
  bond,
  m,
}: {
  book: Book;
  save: Props["save"];
  bond?: Instrument;
  m: Market;
}) {
  const [b, set] = useState<Instrument>(bond || initial);
  const [byPrice, setMode] = useState(
    b.clean !== undefined && b.clean !== null,
  );
  const { value: q, error } = useAnalysis<Quote>("price", b);
  const change = (patch: Partial<Instrument>) =>
    set((prev) => ({ ...prev, ...patch }));
  const owned = book.bonds.find((x) => x.code === b.code);
  return (
    <div className="split">
      <Panel title="固息债参数">
        <div className="fields">
          <label>
            债券代码
            <input
              value={b.code}
              maxLength={48}
              onChange={(e) => change({ code: e.target.value })}
            />
          </label>
          <label>
            债券类型
            <select
              value={b.market}
              onChange={(e) =>
                change({ market: e.target.value as Instrument["market"] })
              }
            >
              {marketOptions}
            </select>
          </label>
          <label>
            结算日
            <input
              type="date"
              value={b.settle}
              onChange={(e) => change({ settle: e.target.value })}
            />
          </label>
          <label>
            到期日
            <input
              type="date"
              value={b.maturity}
              onChange={(e) => change({ maturity: e.target.value })}
            />
          </label>
          <Field
            title="年票息 %"
            value={b.coupon}
            onChange={(coupon) => change({ coupon })}
          />
          <label>
            付息频率
            <select
              value={b.frequency}
              onChange={(e) => change({ frequency: +e.target.value })}
            >
              <option value="1">每年</option>
              <option value="2">每半年</option>
            </select>
          </label>
          <label>
            输入方式
            <select
              value={byPrice ? "price" : "ytm"}
              onChange={(e) => {
                const mode = e.target.value === "price";
                setMode(mode);
                change(
                  mode
                    ? { ytm: undefined, clean: q?.clean ?? 100 }
                    : { clean: undefined, ytm: q?.ytm ?? 2 },
                );
              }}
            >
              <option value="ytm">收益率 → 净价</option>
              <option value="price">净价 → 收益率</option>
            </select>
          </label>
          {byPrice ? (
            <Field
              title="净价 / 百元"
              value={b.clean!}
              onChange={(clean) => change({ clean })}
            />
          ) : (
            <Field
              title="到期收益率 %"
              value={b.ytm!}
              onChange={(ytm) => change({ ytm })}
            />
          )}
          <Field
            title={"持仓面额 · " + (b.market === "us" ? "USD" : "CNY")}
            value={b.face}
            onChange={(face) => change({ face })}
          />
        </div>
        <p>
          {b.source === "model" ? "当前为曲线构造的模型券。" : ""}
          规则付息、按面值到期，Actual/Actual
          (ISMA)，按付息频率复利，付息日不顺延。面额为 0 时仅保存到债券库。
        </p>
        <button
          className="primary wide"
          disabled={!q}
          onClick={() =>
            save([...book.bonds.filter((x) => x.code !== b.code), b])
          }
        >
          {owned ? "更新同码记录" : b.face ? "加入模拟组合" : "保存至债券库"}
        </button>
        {error && <p className="up">{error}</p>}
      </Panel>
      <div className="stack">
        {q && (
          <>
            <Panel title="估值结果">
              <Metrics
                items={[
                  ["净价", fmt(q.clean, 5)],
                  ["全价", fmt(q.dirty, 5)],
                  ["应计利息", fmt(q.accrued, 5)],
                  ["收益率 %", fmt(q.ytm, 5)],
                  ["修正久期", fmt(q.duration, 4)],
                  ["凸性", fmt(q.convexity, 4)],
                  ["DV01 / 百万", fmt(q.dv01)],
                  ["结算金额", fmt((q.dirty * q.face) / 100)],
                ]}
              />
              <Benchmark q={q} m={m} />
            </Panel>
            <Panel
              title="未来现金流 · 每百元面额"
              actions={
                <Export
                  onClick={() =>
                    download(q.code, [
                      ["日期", "现金流"],
                      ...Object.entries(q.cashflows),
                    ])
                  }
                />
              }
            >
              <Flows cash={q.cashflows} />
            </Panel>
          </>
        )}
      </div>
    </div>
  );
}
export function Portfolio({ book, save, edit }: Props) {
  const [shock, setShock] = useState(20);
  const { value: r, error } = useAnalysis<Risk>("risk?shock=" + shock, book);
  const [remove, setRemove] = useState("");
  return (
    <>
      <div className="toolbar">
        <div className="tools">
          <Field
            title="收益率平行移动 · bp"
            value={shock}
            onChange={setShock}
          />
          {[-50, -20, 20, 50].map((n) => (
            <button key={n} onClick={() => setShock(n)}>
              {signed(n, 0)} bp
            </button>
          ))}
        </div>
        <button className="primary" onClick={() => edit({ ...initial })}>
          <Plus size={16} />
          录入持仓
        </button>
      </div>
      {error && <p className="up">{error}</p>}
      {!book.bonds.length && (
        <Panel title="模拟组合">
          <p>
            暂无持仓。从债券库选择模型券定价，或导入持仓文件后计算组合风险。
          </p>
        </Panel>
      )}
      {r &&
        Object.entries(r.totals).map(([curr, s]) => {
          const rows = r.rows.filter(
            (x) => x.face && (x.market === "us") === (curr === "USD"),
          );
          return (
            <Panel
              key={curr}
              title={curr + " 组合 · " + rows.length + " 只"}
              actions={
                <Export
                  onClick={() =>
                    download(curr + "组合压力测试", [
                      ["代码", "市值", "DV01", "冲击(bp)", "损益"],
                      ...rows.map((x) => [
                        x.code,
                        (x.dirty * x.face) / 100,
                        (x.dv01 * x.face) / 1e6,
                        shock,
                        x.shockPnl,
                      ]),
                    ])
                  }
                />
              }
            >
              <Metrics
                items={[
                  ["全价市值", fmt(s.marketValue)],
                  ["修正久期", fmt(s.duration)],
                  ["DV01", fmt(s.dv01)],
                  [
                    "重估损益",
                    <span className={tone(s.pnl)}>{signed(s.pnl)}</span>,
                  ],
                ]}
              />
              <Chart
                height={164}
                labels={rows.map((x) => x.code)}
                lines={[
                  {
                    name: "分券 DV01",
                    data: rows.map((x) => (x.dv01 * x.face) / 1e6),
                    bar: true,
                  },
                ]}
                unit={curr}
              />
              <details>
                <summary>组合现金流</summary>
                <Flows cash={s.cashflows} />
              </details>
            </Panel>
          );
        })}
      {r && r.rows.length > 0 && (
        <Panel title="持仓与自存券">
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>代码</th>
                  <th>结算日</th>
                  <th>币种</th>
                  <th>面额</th>
                  <th>市值</th>
                  <th>DV01</th>
                  <th>重估损益</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {r.rows.map((x) => (
                  <tr key={x.code}>
                    <td>
                      <button
                        className="text"
                        onClick={() =>
                          edit(book.bonds.find((b) => b.code === x.code)!)
                        }
                      >
                        {x.code}
                      </button>
                      {x.source === "model" && <small> · 模型</small>}
                    </td>
                    <td>{x.settle}</td>
                    <td>{x.market === "us" ? "USD" : "CNY"}</td>
                    <td>{fmt(x.face)}</td>
                    <td>{fmt((x.dirty * x.face) / 100)}</td>
                    <td>{fmt((x.dv01 * x.face) / 1e6)}</td>
                    <td className={tone(x.shockPnl)}>{signed(x.shockPnl)}</td>
                    <td>
                      {remove === x.code ? (
                        <div className="tools">
                          <button onClick={() => setRemove("")}>取消</button>
                          <button
                            onClick={() =>
                              save(book.bonds.filter((b) => b.code !== x.code))
                            }
                          >
                            确认移除
                          </button>
                        </div>
                      ) : (
                        <button
                          className="text"
                          aria-label={"移除 " + x.code}
                          onClick={() => setRemove(x.code)}
                        >
                          <Trash2 size={15} />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            持仓以录入时的固定报价计算。按币种汇总，基于收益率冲击逐券重估，不做汇率换算。
          </p>
        </Panel>
      )}
    </>
  );
}
