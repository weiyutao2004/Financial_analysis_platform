import { type ReactNode, Activity, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ChevronDown,
  Database,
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
import { Overview, Curves, Sources, EtfSources } from "./Markets";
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
import { Navigation } from "./Navigation";
import { navigation, readRoute } from "./routes";
import { AccountsDesk } from "./AccountsDesk";
import {
  Studio,
  Permissions,
  costsOf,
  type PaperEntry,
  type Project,
} from "./Studio";
import "./terminal.css";
const replays = ["历史模拟", "分钟回放", "人机对战", "交易复盘"];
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
  const list = navigation(user.role);
  const pages: string[] = list.map((r) => r.page);
  const following: string[] = list
    .filter((r) => r.prefix === "market" && r.page !== "数据源")
    .map((r) => r.page);
  const [targetEtf, findEtf] = useState<{ code: string }>();
  const [account, pickAccount] = useState<PaperEntry>();
  const [project, openProject] = useState<Project>();
  const [fund, choose] = useState("");
  const [charts, setCharts] = useState({ bonds: "", futures: "" });
  const [spotPage, showSpotPage] = useState(0);
  const [session, update] = useState(empty);
  const [active, setActive] = useState<string>(() => readRoute(list).page);
  const current = list.find((r) => r.page === active)!;
  const [history, visit] = useState<string[]>([active]);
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
  useEffect(() => {
    const change = () => go(readRoute(list).page, true);
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  });
  useEffect(() => {
    document.title = tr(current.label) + " · " + tr("衡川研究");
    if (location.hash !== current.path)
      window.history.replaceState(null, "", current.path);
    if (!replays.includes(active) && !selected && !busy) void load();
  }, [active]);
  const go = (page: string, back = false) => {
    const next = list.find((r) => r.page === page);
    if (!next) return;
    if (page !== active && (active === "盘中模拟" || active === "个人模拟盘"))
      pickAccount((old) => (old?.page === active ? undefined : old));

    if (!back && next.path !== location.hash)
      window.history.pushState(null, "", next.path);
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
    if (market && selected?.id !== market.id) setMarket(market);
    openStudy({ ...params, id: (study?.id ?? 0) + 1, snapshot: market!.id });
    go("研究助手");
  };
  const showChart = (t: string) => {
    go(t.startsWith("SGX-") ? "离岸行情" : "行情 K 线");
    setCharts({ ...charts, [t.startsWith("SGX-") ? "futures" : "bonds"]: t });
  };
  const open = (p: Pair) => {
    if (market && selected?.id !== market.id) setMarket(market);
    launch({ pair: p, key: entry.key + 1 });
    go("即期换汇");
  };
  const quote = (p: Pair) => {
    change(p);
    go("货币对行情");
  };
  const desk = { go, fund, choose, session, update };
  const recent = history
    .filter((k) =>
      list.some(
        (r) =>
          r.page === k && ["quick", "research", "agent"].includes(r.prefix),
      ),
    )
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
  const adminPage = current.prefix === "admin";
  const studio = active === "代码策略";
  const index = active === "账户总览";
  const standalone = studio || index || active === "模型设置";
  const etf = etfPages.includes(active);
  const lab = labPages.includes(active),
    paper = active === "ETF 模拟盘" || active === "ETF 回放";
  const live = active === "盘中模拟";
  const training = replays.includes(active);
  const newer = !!(market && latest && latest.id > market.id);
  const old = market && (newer || market.id !== market.versions[0].id);
  const props = { book, save, edit, notify };
  return (
    <div className="workspace terminal">
      <Navigation
        {...{ tools, user, go, quote, history, current, list }}
        etf={(code) => {
          findEtf({ code });
          go("债券 ETF");
        }}
      >
        {adminPage || training || lab || paper || standalone ? null : live ? (
          <span className="muted">OANDA Practice · 独立行情</span>
        ) : (
          <div className="tools snapshot-tools">
            {follows && (
              <button
                onClick={() => {
                  if (market && latest && latest.id !== selected?.id)
                    setMarket(market);
                  go("数据源");
                }}
              >
                数据来源
              </button>
            )}
            {market && (
              <label className="picker">
                <CalendarDays size={16} />
                <select
                  disabled={busy}
                  aria-label={etf ? "利率快照" : "行情快照"}
                  value={market.id}
                  onChange={(e) => load(e.target.value)}
                >
                  {(newer ? latest!.versions : market.versions).map((v, i) => (
                    <option value={v.id} key={v.id}>
                      {etf
                        ? "利率快照 #" + v.id
                        : i === 0
                          ? "最新快照"
                          : "历史 #" + v.id}
                      　{time(v.asof)}
                    </option>
                  ))}
                </select>
                <ChevronDown size={14} />
              </label>
            )}
            <button disabled={busy} className="primary" onClick={() => load()}>
              <RefreshCw className={busy ? "spin" : ""} size={15} />
              {tr(busy ? "同步中" : etf ? "读取利率快照" : "读取最新快照")}
            </button>
          </div>
        )}
      </Navigation>
      <main>
        <div className="content">
          {active === "策略授权" && <Permissions />}
          {index && (
            <AccountsDesk
              open={(page, id) => {
                pickAccount({ page, id });
                go(page);
              }}
            />
          )}
          {active === "模型设置" && <ModelSettings go={go} />}
          {history.includes("代码策略") && (
            <Activity mode={studio ? "visible" : "hidden"}>
              <Studio
                project={project}
                go={go}
                explain={(text) => {
                  if (market) research({ topic: "bonds", pair, text });
                  else notify("请先读取利率快照");
                }}
                deploy={(version, symbols, costs) => {
                  pickAccount({
                    page: "ETF 模拟盘",
                    id: 0,
                    version,
                    symbols,
                    costs,
                  });
                  go("ETF 模拟盘");
                }}
              />
            </Activity>
          )}
          {adminPage && !["ETF 数据维护", "策略授权"].includes(active) && (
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
              <ResearchLab
                page={active}
                go={go}
                template={(config) => {
                  openProject({ config });
                  go("代码策略");
                }}
                deploy={({ id, config }) => {
                  pickAccount({
                    page: "ETF 模拟盘",
                    id: 0,
                    model: id,
                    symbols: [config.symbol, config.benchmark],
                    costs: costsOf(config),
                  });
                  go("ETF 模拟盘");
                }}
              />
            </Activity>
          )}
          {paper && (
            <EtfPaper
              mode={active === "ETF 回放" ? "replay" : "daily"}
              initial={account?.page === active ? account : undefined}
              key={active}
              remember={(id) =>
                pickAccount((old) => ({
                  ...(!old?.id || old?.id === id ? old : {}),
                  id,
                  page: active,
                }))
              }
              project={(id) => {
                openProject({ id });
                go("代码策略");
              }}
            />
          )}
          {(etf || history.some((v) => etfPages.includes(v))) && (
            <Activity mode={etf ? "visible" : "hidden"}>
              <EtfDesk
                target={targetEtf}
                project={(symbol, benchmark) => {
                  openProject({ symbol, benchmark });
                  go("代码策略");
                }}
                m={market}
                user={user}
                persist={persist}
                page={etf ? active : history.find((k) => etfPages.includes(k))!}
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
              <LiveDesk
                initial={account?.page === active ? account.id : undefined}
              />
            </div>
          )}
          {follows && failed && (
            <p className="warning">
              {tr("自动检查快照失败，保留当前数据，稍后重试。")}
            </p>
          )}
          {!standalone &&
            newer &&
            !lab &&
            !paper &&
            !training &&
            !live &&
            !adminPage && (
              <button className="strategy-info" onClick={() => load()}>
                {tr("行情已更新，当前研究仍使用快照")} #{market!.id} ·{" "}
                {tr("读取最新快照")} #{latest!.id}
              </button>
            )}
          {!standalone &&
            !training &&
            !etf &&
            !lab &&
            !paper &&
            !live &&
            !adminPage &&
            market &&
            active !== "数据源" &&
            (problem || old || market.checks.some((c) => !c.ok) || stale) && (
              <button className="warning" onClick={() => go("数据源")}>
                {old ? "正在查看历史行情快照，持仓仍为当前版本。 " : ""}
                {problem || stale ? "部分行情过期、不可用或使用缓存。 " : ""}
                {market.checks.some((c) => !c.ok) ? "交叉检查超出阈值。 " : ""}
                查看数据源与更新状态
              </button>
            )}
          {market &&
            !standalone &&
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
                  [
                    "ETF 模拟盘",
                    "ETF 回放",
                    "账户总览",
                    "代码策略",
                    "模型设置",
                  ].includes(page) ||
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
                          findEtf={(code) => {
                            findEtf({ code });
                            go("债券 ETF");
                          }}
                        />
                      )}
                      {page === "研究助手" && (
                        <>
                          <div className="tools">
                            {study && (
                              <button
                                onClick={() =>
                                  go(
                                    study.text
                                      ? "代码策略"
                                      : study.topic === "spot"
                                        ? "即期换汇"
                                        : study.topic === "bonds"
                                          ? "信用债"
                                          : "货币对行情",
                                  )
                                }
                              >
                                ← 返回引用页面
                              </button>
                            )}
                            <span className="muted">
                              选择引用范围，核对证据后再发送。智能体无下单权限。
                            </span>
                          </div>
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
                        </>
                      )}

                      {(page === "个人模拟盘" || page === "历史决策") && (
                        <Trading
                          accountId={
                            account?.page === page ? account.id : undefined
                          }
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
                      {page === "数据源" && (
                        <>
                          <EtfSources
                            admin={user.role === "admin"}
                            open={(code) => {
                              if (user.role === "admin") go("ETF 数据维护");
                              else {
                                findEtf({ code });
                                go("债券 ETF");
                              }
                            }}
                          />
                          <Sources m={market} />
                        </>
                      )}
                    </div>
                  </Activity>
                );
              })}
            </div>
          ) : standalone ||
            lab ||
            paper ||
            etf ||
            live ||
            adminPage ||
            training ? null : (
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
