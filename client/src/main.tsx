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

import { EtfPaper } from "./EtfPaper";
import { RateCompare } from "./RateCompare";
import {
  Government,
  type Region,
  Money,
  USCredit,
  RateShelf,
} from "./RateMarkets";
import { Tabs } from "./common";
import { Credit } from "./Credit";
import { watchKeys, toggleKey } from "./watchlist";
import { Workbench, FxMarket, dollarEuro } from "./FxMarket";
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
import { ResearchBoundary } from "./Enrollment";
import { Admin } from "./Admin";
import { tr } from "./i18n";
import { Navigation } from "./Navigation";
import { navigation, readRoute } from "./routes";
import { AccountsDesk } from "./AccountsDesk";
import { KitCenter, TokenCenter } from "./ResearchTools";
import { LocalStudio } from "./LocalStudio";
import { Studio, Permissions, type PaperEntry, type Project } from "./Studio";
import "./terminal.css";
const replays = ["历史模拟", "分钟回放", "人机对战", "交易复盘"];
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
    .filter((r) => r.prefix === "market")
    .map((r) => r.page);
  const [targetEtf, findEtf] = useState<{ code: string }>();
  const [account, pickAccount] = useState<PaperEntry>();
  const [project, openProject] = useState<Project>();
  const [region, changeRegion] = useState<Region>("中国");
  const us = region === "美国";
  const [fund, choose] = useState("");
  const [charts, setCharts] = useState({ bonds: "", futures: "" });
  const [spotPage, showSpotPage] = useState(0);
  const [session, update] = useState(empty);
  const [binding, bind] = useState("");
  const [active, setActive] = useState<string>(() => readRoute(list).page);
  const current = list.find((r) => r.page === active)!;
  const [history, visit] = useState<string[]>([active]);
  const watch = watchKeys(user.prefs).flatMap((key): Pair[] => {
    const [target, origin] = key.split("/") as [Pair["target"], Pair["origin"]];
    return codes.includes(target) && codes.includes(origin) && target !== origin
      ? [{ origin, target }]
      : [];
  });
  const [pair, change] = useState<Pair>(dollarEuro);
  const [study, openStudy] = useState<
    Launch & { id: number; snapshot: number }
  >();
  const [creditId, openCredit] = useState(0);
  const [entry, launch] = useState<{ pair?: Pair; fund?: string; key: number }>(
    { key: 0 },
  );
  const toggle = (p: Pair) =>
    persist((latest) => toggleKey(latest, pairName(p)));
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
    if (
      page !== active &&
      (active === "盘中模拟" ||
        active === "个人模拟盘" ||
        active === "ETF 模拟盘" ||
        active === "ETF 回放")
    )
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
    if (!t.startsWith("SGX-")) changeRegion(t === "美国国债" ? "美国" : "中国");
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
  const standalone =
    current.prefix === "research" || index || active === "模型设置";
  const etf = etfPages.includes(active);
  const paper = active === "ETF 模拟盘" || active === "ETF 回放";
  const live = active === "盘中模拟";
  const training = replays.includes(active);
  const newer = !!(market && latest && latest.id > market.id);
  const old = market && (newer || market.id !== market.versions[0].id);
  const props = { book, save, edit, notify };
  return (
    <div
      className={
        "workspace terminal" + (studio ? " coding" : live ? " dealing" : "")
      }
    >
      <Navigation
        {...{ tools, user, go, quote, history, current, list }}
        etf={(code) => {
          changeRegion("中国");
          findEtf({ code });
          go("债券 ETF");
        }}
      >
        {adminPage || training || paper || standalone ? null : live ? (
          <span className="muted fx-extra">OANDA Practice</span>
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
          {current.prefix === "market" && current.section === "利率" && (
            <div className="region-nav">
              <Tabs
                options={["中国", "美国", "中美对比"]}
                value={active === "中美对比" ? active : region}
                onChange={(v) => {
                  if (v === "中美对比") {
                    go(v);
                    return;
                  }
                  changeRegion(v as Region);
                  if (active === "中美对比")
                    go(
                      history.find(
                        (p) =>
                          p !== "中美对比" &&
                          list.some(
                            (l) =>
                              l.page === p &&
                              l.prefix === "market" &&
                              l.section === "利率",
                          ),
                      ) ?? "市场概览",
                    );
                }}
              />
              <span className="muted">
                {active === "中美对比"
                  ? "同日观测 · 美减中"
                  : us
                    ? "USD · 美国市场"
                    : "CNY · 中国市场"}
              </span>
            </div>
          )}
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
          {(current.prefix === "research" || history.includes("代码策略")) && (
            <ResearchBoundary visible={current.prefix === "research"}>
              {active === "Python SDK" && (
                <KitCenter
                  tokens={() => {
                    bind("");
                    go("令牌管理");
                  }}
                />
              )}
              {active === "令牌管理" && (
                <TokenCenter initial={binding} clear={() => bind("")} />
              )}
              {active === "本地策略" && (
                <LocalStudio
                  go={go}
                  token={(run) => {
                    bind(run);
                    go("令牌管理");
                  }}
                  account={(id) => {
                    pickAccount({ id, page: "ETF 模拟盘" });
                    go("ETF 模拟盘");
                  }}
                />
              )}
              {history.includes("代码策略") && (
                <Activity mode={studio ? "visible" : "hidden"}>
                  <Studio
                    project={project}
                    go={go}
                    explain={(text) => {
                      if (market) research({ topic: "bonds", pair, text });
                      else notify("请先读取利率快照");
                    }}
                    admin={user.role === "admin"}
                    account={(id) => {
                      pickAccount({ id, page: "ETF 模拟盘" });
                      go("ETF 模拟盘");
                    }}
                  />
                </Activity>
              )}
            </ResearchBoundary>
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
          {paper && (
            <EtfPaper
              mode={active === "ETF 回放" ? "replay" : "daily"}
              initial={account?.page === active ? account : undefined}
              key={active}
              remember={(id) => pickAccount({ id, page: active })}
              project={(id) => {
                openProject({ id });
                go("代码策略");
              }}
            />
          )}
          {active === "债券 ETF" && us && market && (
            <div className="stack">
              <RateShelf
                m={market}
                group="美国债券 ETF"
                title="美国债券 ETF · 收盘价"
                note="SHY、IEF、TLT 跟踪美国国债，LQD 和 HYG 跟踪公司债。美元收盘价仅供观察，不作为含分红总回报或境内 ETF 模拟成交价格。"
              />
            </div>
          )}
          {(etf || history.some((v) => etfPages.includes(v))) && (
            <Activity
              mode={
                etf && !(active === "债券 ETF" && us) ? "visible" : "hidden"
              }
            >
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
          {follows &&
            market?.market_asof &&
            ["repair", "backfill"].includes(market.publication_type ?? "") && (
              <small className="strategy-info">
                {tr("本次仅更新利率数据，其他行情采集于")}{" "}
                {time(market.market_asof)} · UTC+8
              </small>
            )}
          {follows && failed && (
            <p className="warning">
              {tr("自动检查快照失败，保留当前数据，稍后重试。")}
            </p>
          )}
          {!standalone &&
            newer &&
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
                  [
                    "ETF 模拟盘",
                    "ETF 回放",
                    "账户总览",
                    "代码策略",
                    "本地策略",
                    "Python SDK",
                    "令牌管理",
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
                          open={open}
                          quote={quote}
                          go={(dest) => {
                            if (dest === "离岸行情") showSpotPage((n) => n + 1);
                            go(dest);
                          }}
                          showAA={() => {
                            changeRegion("中国");
                            openCredit((n) => n + 1);
                            go("信用债");
                          }}
                          recent={recent}
                          findEtf={(code) => {
                            changeRegion("中国");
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
                      {page === "货币市场" && <Money m={market} us={us} />}
                      {page === "信用债" && us && (
                        <USCredit
                          m={market}
                          go={go}
                          analyze={() => research({ pair, topic: "bonds" })}
                        />
                      )}
                      {page === "信用债" && !us && (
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
                      {page === "中美对比" && (
                        <RateCompare m={market} session={session} />
                      )}
                      {page === "市场概览" && (
                        <>
                          <Government m={market} region={region} />
                          <Overview
                            key={region}
                            m={market}
                            go={go}
                            us={us}
                            change={changeRegion}
                          />
                        </>
                      )}
                      {page === "收益率曲线" && (
                        <>
                          <Curves
                            key={region}
                            us={us}
                            m={market}
                            showChart={showChart}
                          />
                          {us && (
                            <RateShelf
                              m={market}
                              group="美国实际利率"
                              title="美国国债 · 实际利率（TIPS）"
                              initial="10 年"
                              note="美国财政部通胀保值国债平价实际收益率。"
                            />
                          )}
                        </>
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
                          key={region + charts.bonds}
                          us={us}
                          initial={
                            us
                              ? "美国国债"
                              : charts.bonds === "美国国债"
                                ? "中国国债"
                                : charts.bonds
                          }
                        />
                      )}
                      {page === "基准利率" && (
                        <Benchmarks
                          key={region}
                          initial={us ? "USD" : "CNY"}
                          m={market}
                        />
                      )}
                      {page === "货币基金" && (
                        <Funds
                          key={region}
                          currency={us ? "USD" : "CNY"}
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
                                changeRegion("中国");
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
