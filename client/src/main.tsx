import { type ReactNode, Activity, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowLeftRight,
  ChartNoAxesCombined,
  ChevronDown,
  Database,
  LayoutDashboard,
  FlaskConical,
  Bot,
  Wallet,
  Settings2,
  ShieldCheck,
  RefreshCw,
  X,
  CalendarDays,
} from "lucide-react";
import { EtfDesk, etfPages } from "./EtfDesk";
import { EtfAdmin } from "./EtfAdmin";
import { ResearchLab, labPages } from "./ResearchLab";
import { EtfPaper } from "./EtfPaper";
import { Credit } from "./Credit";
import { Workbench, FxMarket, dollarEuro, yuanDollar } from "./FxMarket";
import { type Pair, codes, pairName } from "./cross";
import { api, time, type Market, type Book, type Instrument } from "./common";
import { Overview, Curves, Sources } from "./Markets";
import { Library, Pricing, Portfolio, instrument } from "./Bonds";
import { Spot } from "./Spot";
import { Carry } from "./Carry";
import { Benchmarks } from "./Benchmarks";
import { Candles } from "./Candles";
import { useLatestMarket } from "./useDashboard";
import { Funds, empty } from "./Research";
import { Backtest } from "./Backtest";
import "./style.css";

import "./desk.css";
import { Advisor, ModelSettings, type Launch } from "./Advisor";
import { Arena } from "./Arena";
import { Training } from "./Training";
import "./arena.css";
import { LiveDesk } from "./LiveDesk";
import { Trading } from "./Trading";

import { Gate, type Session, type Update } from "./Account";
import { Admin } from "./Admin";
import { tr } from "./i18n";
const following = [
  "研究工作台",
  "离岸行情",
  "货币对行情",
  "市场概览",
  "数据源",
];
const replays = ["历史模拟", "分钟回放", "人机对战", "交易复盘"];
const personal = [
  ["我的首页", LayoutDashboard, ["研究工作台"]],
  [
    "市场行情",
    ChartNoAxesCombined,
    [
      "货币对行情",
      "离岸行情",
      "市场概览",
      "收益率曲线",
      "信用债",
      "债券 ETF",
      "行情 K 线",
      "货币基金",
      "基准利率",
    ],
  ],
  [
    "分析工具",
    ArrowLeftRight,
    [
      "即期换汇",
      "外汇套息",
      "期货回测",
      "债券库",
      "单券定价",
      "组合风险",
      "ETF 研究",
      "ETF 回测",
    ],
  ],
  ["决策助手", Bot, ["研究助手", "历史决策"]],
  [
    "模拟交易",
    Wallet,
    [
      "盘中模拟",
      "历史模拟",
      "分钟回放",
      "人机对战",
      "交易复盘",
      "个人模拟盘",
      "ETF 模拟盘",
    ],
  ],
  ["数据中心", Database, ["数据源"]],
  ["我的模型", Settings2, ["模型设置"]],
  ["策略研究", FlaskConical, labPages],
] as const;
const administration = [
  "管理后台",
  ShieldCheck,
  [
    "公共数据维护",
    "行情接入",
    "历史行情管理",
    "自动维护",
    "ETF 数据维护",
    "账户管理",
    "邀请码管理",
  ],
] as const;
const labels: Record<string, string> = {
  外汇套息: "远期情景",
  即期换汇: "即期套息",
  "行情 K 线": "利率 K 线",
  离岸行情: "离岸 K 线",
  研究工作台: "概览",
  市场概览: "利率市场",
};
function initialWatch(watch?: string[] | null) {
  if (watch)
    return watch.flatMap((x) => {
      const [target, origin] = x.split("/") as [Pair["target"], Pair["origin"]];
      return codes.includes(target) &&
        codes.includes(origin) &&
        target !== origin
        ? [{ origin, target }]
        : [];
    });
  return [
    dollarEuro,
    yuanDollar,
    { origin: "JPY", target: "USD" },
    { origin: "USD", target: "GBP" },
  ] as Pair[];
}
function App({
  user,
  persist,
  tools,
}: {
  user: Session;
  persist: Update;
  tools: ReactNode;
}) {
  const manager = user.role !== "user";
  const nav =
    user.role === "admin"
      ? [administration, personal[5]]
      : manager
        ? [...personal, administration]
        : [...personal];
  const pages = nav.flatMap((n) => [...n[2]]);

  const [fund, choose] = useState("");
  const [charts, setCharts] = useState({ bonds: "", futures: "" });
  const [spotPage, showSpotPage] = useState(0);
  const [session, update] = useState(empty);
  const [active, setActive] = useState<string>(() => {
    try {
      const saved = sessionStorage.getItem(user.session + "-training-view");
      if (user.role !== "admin" && saved && replays.includes(saved))
        return saved;
    } catch {}
    return nav[0][2][0];
  });
  const [history, visit] = useState<string[]>([]);
  const [watch, setWatch] = useState<Pair[]>(() =>
    initialWatch(user.prefs.watch),
  );
  const [pair, change] = useState<Pair>(dollarEuro);
  const [study, openStudy] = useState<
    Launch & { id: number; snapshot: number }
  >();
  const [creditId, openCredit] = useState(0);
  const [entry, launch] = useState<{ pair?: Pair; fund?: string; key: number }>(
    { key: 0 },
  );
  const group = nav.findIndex((n) => n[2].some((p) => p === active));
  const toggle = (p: Pair) => {
    const active = watch.some((v) => pairName(v) === pairName(p));
    const next = active
      ? watch.filter((v) => pairName(v) !== pairName(p))
      : [...watch, p];
    setWatch(next);
    persist({ watch: next.map(pairName) });
  };
  const [selected, setMarket] = useState<Market>();
  const [book, setBook] = useState<Book>({ version: 0, bonds: [] });
  const [editing, setEdit] = useState<Instrument>();
  const [editId, startEdit] = useState(0);
  const [busy, setBusy] = useState(true);
  const [status, notify] = useState("");
  const follows = following.includes(active);
  const { latest, failed } = useLatestMarket(selected, follows && !busy);
  const market = follows ? latest : selected;
  useEffect(() => {
    if (!selected && latest && !busy) setMarket(latest);
  }, [selected, latest, busy]);
  const [saving, lock] = useState(false);
  async function load(id?: string, refresh = false) {
    setBusy(true);
    try {
      if (refresh) await api("refresh", {});
      const m = await api<Market>("market" + (id ? "?snapshot=" + id : ""));
      setMarket(m);
      if (refresh)
        notify(
          tr("采集完成") +
            " · #" +
            m.id +
            (m.quality
              ? " · " +
                tr("需关注") +
                " " +
                m.quality.issues.length +
                " / " +
                Object.keys(m.quality.rows).length
              : ""),
        );
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!replays.includes(active)) load();
    else setBusy(false);
    if (user.role !== "admin")
      api<Book>("book")
        .then(setBook)
        .catch((e) => notify(e.message));
  }, []);
  useEffect(() => {
    if (status) {
      const t = setTimeout(() => notify(""), 5200);
      return () => clearTimeout(t);
    }
  }, [status]);
  const go = (page: string) => {
    try {
      if (replays.includes(page))
        sessionStorage.setItem(user.session + "-training-view", page);
      else sessionStorage.removeItem(user.session + "-training-view");
    } catch {}
    if (replays.includes(active) && !market && !replays.includes(page) && !busy)
      void load();
    if (page === "离岸行情" && charts.futures.startsWith("SGX-"))
      setCharts({ ...charts, futures: "" });
    setActive(page);
    visit((h) => [page, ...h.filter((x) => x !== page)]);
    window.scrollTo(0, 0);
  };
  async function save(bonds: Instrument[]) {
    if (saving) return false;
    lock(true);
    try {
      const { version } = await api<{ version: number }>(
        "book",
        { bonds, version: book.version },
        "PUT",
      );
      setBook({ version, bonds });
      notify("已保存 · 持仓版本 " + version);
      return true;
    } catch (e) {
      notify((e as Error).message);
      return false;
    } finally {
      lock(false);
    }
  }
  const research = (params: Launch) => {
    openStudy({ ...params, id: (study?.id ?? 0) + 1, snapshot: market!.id });
    go("研究助手");
  };
  const showChart = (t: string) => {
    go(t.startsWith("SGX-") ? "离岸行情" : "行情 K 线");
    setCharts({ ...charts, [t.startsWith("SGX-") ? "futures" : "bonds"]: t });
  };
  const open = (p: Pair) => {
    launch({ pair: p, key: entry.key + 1 });
    go("即期换汇");
  };
  const quote = (p: Pair) => {
    change(p);
    go("货币对行情");
  };
  const desk = { go, fund, choose, session, update };
  const recent = history
    .filter((k) => !["研究工作台", "市场概览"].includes(k))
    .slice(0, 4);
  const problem =
    !market?.quality &&
    market &&
    ["cn", "cdb", "us", "zero", "fx"].some(
      (k) =>
        market.reports[k]?.state !== "已校验" ||
        (Date.now() - Date.parse(market.reports[k].last)) / 86400000 > 6,
    );
  const edit = (b: Instrument) => {
    startEdit((i) => i + 1);
    setEdit(b);
    go("单券定价");
  };
  const stale = market?.quality
    ? market.quality.issues.length > 0
    : market &&
      [
        market.credit?.reports,
        market.onshore?.reports,
        market.benchmarks?.reports,
      ].some(
        (reports) =>
          reports &&
          Object.values(reports).some(
            (r) => r.state === "缓存" || r.state === "已过期",
          ),
      );
  const adminPage = nav[group][0] === "管理后台";
  const etf = etfPages.includes(active);
  const lab = labPages.includes(active),
    paper = active === "ETF 模拟盘";
  const live = active === "盘中模拟";
  const training = replays.includes(active);
  const newer = !!(market && latest && latest.id > market.id);
  const old = market && (newer || market.id !== market.versions[0].id);
  const props = { book, save, edit, notify };
  return (
    <div className="workspace">
      <div className="mast">
        <div className="mast-inner">
          <div className="brand">
            <img src="/logo.svg" alt="" />
            {tr("衡川研究")}
          </div>
          <nav aria-label="市场导航">
            {nav.map(([title, Icon, items], i) => (
              <button
                key={title}
                aria-pressed={i === group}
                onClick={() =>
                  go(
                    i === group
                      ? items[0]
                      : (history.find((x) => items.some((k) => k === x)) ??
                          items[0]),
                  )
                }
              >
                <Icon size={17} />
                {tr(title)}
              </button>
            ))}
          </nav>
          <span className="connection">
            {tr(
              training
                ? "历史模拟"
                : live
                  ? "盘中服务"
                  : failed
                    ? "连接异常"
                    : market
                      ? "快照已加载"
                      : "等待数据",
            )}
            　·　v0.14.0
          </span>
        </div>
      </div>
      <main>
        <div className="top-line">
          <b>{tr(nav[group][0])}</b>
          {tools}
        </div>
        <header>
          <div className="subnav" role="group" aria-label="研究页面">
            {nav[group][2].map((title) => (
              <button
                key={title}
                aria-pressed={title === active}
                onClick={() => go(title)}
              >
                {tr(labels[title] ?? title)}
              </button>
            ))}
          </div>
          {adminPage || training || lab || paper ? null : live ? (
            <span className="muted">OANDA Practice · 独立行情</span>
          ) : (
            <div className="tools">
              {market && (
                <label className="picker">
                  <CalendarDays size={16} />
                  <select
                    disabled={busy}
                    aria-label={etf ? "利率快照" : "行情快照"}
                    value={market.id}
                    onChange={(e) => load(e.target.value)}
                  >
                    {(newer ? latest!.versions : market.versions).map(
                      (v, i) => (
                        <option value={v.id} key={v.id}>
                          {etf
                            ? "利率快照 #" + v.id
                            : i === 0
                              ? "最新快照"
                              : "历史 #" + v.id}
                          　{time(v.asof)}
                        </option>
                      ),
                    )}
                  </select>
                  <ChevronDown size={14} />
                </label>
              )}
              <button
                disabled={busy}
                className="primary"
                onClick={() => load(undefined, manager && !etf)}
              >
                <RefreshCw className={busy ? "spin" : ""} size={15} />
                {tr(
                  busy
                    ? "同步中"
                    : etf
                      ? "读取利率快照"
                      : manager
                        ? "刷新数据"
                        : "读取最新快照",
                )}
              </button>
            </div>
          )}
        </header>
        <div className="content">
          {adminPage && active !== "ETF 数据维护" && (
            <Admin
              key={active}
              page={active}
              market={market}
              reload={() => load()}
              sync={() => load(undefined, true)}
              busy={busy}
            />
          )}
          {active === "ETF 数据维护" && <EtfAdmin />}
          {(lab || history.some((v) => labPages.includes(v))) && (
            <Activity mode={lab ? "visible" : "hidden"}>
              <ResearchLab page={active} go={go} />
            </Activity>
          )}
          {(paper || history.includes("ETF 模拟盘")) && (
            <Activity mode={paper ? "visible" : "hidden"}>
              <EtfPaper />
            </Activity>
          )}
          {(etf || history.some((v) => etfPages.includes(v))) && (
            <Activity mode={etf ? "visible" : "hidden"}>
              <EtfDesk
                m={market}
                user={user}
                persist={persist}
                page={active}
                go={go}
              />
            </Activity>
          )}
          {active === "历史模拟" && (
            <>
              <div className="toolbar">
                <b>日度参考汇率</b>
                <button onClick={() => go("分钟回放")}>OANDA 分钟回放 →</button>
              </div>
              <Training snapshot={market?.id} />
            </>
          )}
          {training && active !== "历史模拟" && (
            <Arena key={active} page={active} />
          )}
          {live && (
            <div className="stack">
              <LiveDesk />
            </div>
          )}
          {failed && (
            <p className="warning">
              {tr("自动检查快照失败，保留当前数据，稍后重试。")}
            </p>
          )}
          {newer && !lab && !paper && !training && !live && !adminPage && (
            <button className="strategy-info" onClick={() => load()}>
              {tr("行情已更新，当前研究仍使用快照")} #{market!.id} ·{" "}
              {tr("读取最新快照")} #{latest!.id}
            </button>
          )}
          {!training &&
            !etf &&
            !lab &&
            !paper &&
            !live &&
            !adminPage &&
            market &&
            (problem || old || market.checks.some((c) => !c.ok) || stale) && (
              <button className="warning" onClick={() => go("数据源")}>
                {old ? "正在查看历史行情快照，持仓仍为当前版本。 " : ""}
                {problem || stale ? "部分行情过期、不可用或使用缓存。 " : ""}
                {market.checks.some((c) => !c.ok) ? "交叉检查超出阈值。 " : ""}
                查看数据源与更新状态
              </button>
            )}
          {market &&
            !etf &&
            !lab &&
            !paper &&
            !training &&
            !adminPage &&
            !live &&
            market.revision && (
              <div className="strategy-info">
                {tr("修订快照")} #{market.id} ·{" "}
                {market.revision.dataset || "#" + market.revision.restore} ·{" "}
                {market.revision.reason}
              </div>
            )}
          {market ? (
            <div key={selected?.id}>
              {pages.map((page) => {
                const market =
                  (following.includes(page) ? latest : selected) ?? latest!;
                if (
                  etfPages.includes(page) ||
                  labPages.includes(page) ||
                  page === "ETF 模拟盘" ||
                  page === "盘中模拟" ||
                  replays.includes(page) ||
                  (page !== active && !history.includes(page))
                )
                  return null;
                return (
                  <Activity
                    key={page}
                    mode={active === page ? "visible" : "hidden"}
                  >
                    <div className="stack">
                      {page === "研究工作台" && (
                        <Workbench
                          m={market}
                          prefs={user.prefs}
                          persist={persist}
                          watch={watch}
                          open={open}
                          quote={quote}
                          go={(dest) => {
                            if (dest === "离岸行情") showSpotPage((n) => n + 1);
                            go(dest);
                          }}
                          showAA={() => {
                            openCredit((n) => n + 1);
                            go("信用债");
                          }}
                          recent={recent}
                        />
                      )}
                      {page === "研究助手" && (
                        <Advisor
                          key={study?.id}
                          m={market}
                          go={go}
                          initial={
                            study?.snapshot === market.id
                              ? study
                              : { pair, topic: "market" }
                          }
                        />
                      )}
                      {page === "模型设置" && <ModelSettings go={go} />}
                      {(page === "个人模拟盘" || page === "历史决策") && (
                        <Trading
                          latest={() => load()}
                          m={market}
                          go={go}
                          paper={page === "个人模拟盘"}
                          initial={pair}
                        />
                      )}
                      {page === "货币对行情" && (
                        <FxMarket
                          mode={user.prefs.fxMode ?? "blend"}
                          analyze={() => research({ pair, topic: "market" })}
                          m={market}
                          pair={pair}
                          change={change}
                          watch={watch}
                          toggle={toggle}
                          open={open}
                        />
                      )}
                      {page === "信用债" && (
                        <Credit
                          analyze={() => research({ pair, topic: "bonds" })}
                          key={creditId}
                          m={market}
                          go={go}
                        />
                      )}
                      {page === "离岸行情" && (
                        <Candles
                          m={market}
                          key={charts.futures + spotPage}
                          offshore
                          mode={user.prefs.fxMode ?? "blend"}
                          initial={charts.futures}
                        />
                      )}
                      {page === "市场概览" && <Overview m={market} go={go} />}
                      {page === "收益率曲线" && (
                        <Curves m={market} showChart={showChart} />
                      )}
                      {page === "债券库" && <Library m={market} {...props} />}
                      {page === "单券定价" && (
                        <Pricing
                          key={editId}
                          m={market}
                          book={book}
                          save={save}
                          bond={
                            editing ||
                            (market.models[3] && {
                              ...instrument(market.models[3]),
                              face: 1000000,
                            })
                          }
                        />
                      )}
                      {page === "组合风险" && (
                        <Portfolio m={market} {...props} />
                      )}
                      {page === "外汇套息" && (
                        <>
                          <div className="toolbar">
                            <span className="muted">美元短债 · 远期情景</span>
                            <div className="tools">
                              <button onClick={() => go("即期换汇")}>
                                即期换汇回测
                              </button>
                              <button
                                className="primary"
                                onClick={() => go("期货回测")}
                              >
                                货币基金与期货回测
                              </button>
                            </div>
                          </div>
                          <Carry m={market} />
                        </>
                      )}
                      {page === "行情 K 线" && (
                        <Candles
                          m={market}
                          key={charts.bonds}
                          initial={charts.bonds}
                        />
                      )}
                      {page === "基准利率" && <Benchmarks m={market} />}
                      {page === "货币基金" && (
                        <Funds
                          m={market}
                          {...desk}
                          startSpot={(code) => {
                            launch({ fund: code, key: entry.key + 1 });
                            go("即期换汇");
                          }}
                        />
                      )}
                      {page === "即期换汇" && (
                        <Spot
                          analyze={(pair, scenario) =>
                            research({ pair, scenario, topic: "spot" })
                          }
                          m={market}
                          {...desk}
                          fund={entry.fund ?? ""}
                          key={entry.key}
                          initial={entry.pair}
                        />
                      )}
                      {page === "期货回测" && (
                        <Backtest
                          m={market}
                          {...desk}
                          showContract={showChart}
                        />
                      )}
                      {page === "数据源" && <Sources m={market} />}
                    </div>
                  </Activity>
                );
              })}
            </div>
          ) : lab || paper || etf || live || adminPage || training ? null : (
            <div className="empty">
              <Database size={32} />
              <h2>{busy ? "正在读取行情…" : "尚无行情快照"}</h2>
              <button
                className="primary"
                disabled={busy}
                onClick={() => load(undefined, manager)}
              >
                {tr(manager ? "同步公开数据" : "读取最新快照")}
              </button>
            </div>
          )}
        </div>
      </main>
      {status && !live && (
        <div role="status" className="toast">
          {status}
          <button aria-label="关闭" onClick={() => notify("")}>
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <Gate>
    {(user, persist, tools) => (
      <App key={user.session} user={user} persist={persist} tools={tools} />
    )}
  </Gate>,
);
