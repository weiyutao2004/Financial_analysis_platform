import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  Coins,
  Banknote,
  ChartCandlestick,
  History,
  ArrowLeftRight,
  BriefcaseBusiness,
  Calculator,
  ChartNoAxesCombined,
  ChevronDown,
  Database,
  LayoutDashboard,
  Menu,
  RefreshCw,
  TableProperties,
  X,
  CalendarDays,
} from "lucide-react";
import { api, time, type Market, type Book, type Instrument } from "./common";
import { Overview, Curves, Sources } from "./Markets";
import { Library, Pricing, Portfolio, instrument } from "./Bonds";
import { Spot } from "./Spot";
import { Carry } from "./Carry";
import { Candles } from "./Candles";
import { Funds, empty } from "./Research";
import { Backtest } from "./Backtest";
import "./style.css";

const nav = [
  ["市场概览", LayoutDashboard],
  ["收益率曲线", ChartNoAxesCombined],
  ["行情 K 线", ChartCandlestick],
  ["货币基金", Coins],
  ["债券库", TableProperties],
  ["单券定价", Calculator],
  ["组合风险", BriefcaseBusiness],
  ["外汇套息", ArrowLeftRight],
  ["即期换汇", Banknote],
  ["期货回测", History],
  ["数据源", Database],
] as const;
function App() {
  const [fund, choose] = useState("");
  const [contract, setContract] = useState("");
  const [session, update] = useState(empty);
  const [active, setActive] = useState("市场概览");
  const [menu, setMenu] = useState(false);
  const [market, setMarket] = useState<Market>();
  const [book, setBook] = useState<Book>({ version: 0, bonds: [] });
  const [editing, setEdit] = useState<Instrument>();
  const [busy, setBusy] = useState(true);
  const [status, notify] = useState("");
  const [saving, lock] = useState(false);
  async function load(id?: string, refresh = false) {
    setBusy(true);
    try {
      if (refresh) await api("refresh", {});
      const m = await api<Market>("market" + (id ? "?snapshot=" + id : ""));
      setMarket(m);
      if (refresh)
        notify(
          "采集完成 · " +
            Object.values(m.reports).filter((r) => r.state === "已校验")
              .length +
            " 个来源通过基础校验",
        );
    } catch (e) {
      notify((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    load();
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
    setContract("");
    setActive(page);
    setMenu(false);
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
  const showChart = (t: string) => {
    go("行情 K 线");
    setContract(t);
  };
  const desk = { go, fund, choose, session, update };
  const problem =
    market &&
    ["cn", "cdb", "us", "zero", "fx"].some(
      (k) =>
        market.reports[k].state !== "已校验" ||
        (Date.now() - Date.parse(market.reports[k].last)) / 86400000 > 6,
    );
  const edit = (b: Instrument) => {
    setEdit(b);
    go("单券定价");
  };
  const old = market && market.id !== market.versions[0].id;
  const props = { book, save, edit, notify };
  return (
    <>
      {menu && <div className="overlay" onClick={() => setMenu(false)} />}
      <aside className={menu ? "open" : ""}>
        <div className="brand">
          <img src="/logo.svg" alt="" />
          衡川固收
        </div>
        <nav>
          {nav.map(([title, Icon], i) => (
            <React.Fragment key={title}>
              {([0, 5].includes(i) || title === "数据源") && (
                <small>
                  {i === 0 ? "市场研究" : i === 5 ? "分析工具" : "系统"}
                </small>
              )}
              <button
                className={active === title ? "active" : ""}
                onClick={() => go(title)}
              >
                <Icon size={18} strokeWidth={1.8} />
                {title}
                {title === "数据源" &&
                  market &&
                  Object.values(market.reports).some(
                    (r) => r.state !== "已校验",
                  ) && <span className="alert-dot" />}
              </button>
            </React.Fragment>
          ))}
        </nav>
        <div className="side-bottom">
          <Activity size={17} />
          <div>
            {market ? "服务已连接" : "等待数据"}
            <small>研究终端 · v0.3.1</small>
          </div>
        </div>
      </aside>
      <main>
        <header>
          <div className="tools">
            <button className="hamburger" onClick={() => setMenu(true)}>
              <Menu size={20} />
            </button>
            <h1>{active}</h1>
          </div>
          <div className="tools">
            {market && (
              <label className="picker">
                <CalendarDays size={16} />
                <select
                  disabled={busy}
                  aria-label="行情快照"
                  value={market.id}
                  onChange={(e) => load(e.target.value)}
                >
                  {market.versions.map((v, i) => (
                    <option value={v.id} key={v.id}>
                      {i === 0 ? "最新快照" : "历史 #" + v.id}　{time(v.asof)}
                    </option>
                  ))}
                </select>
                <ChevronDown size={14} />
              </label>
            )}
            <button
              disabled={busy}
              className="primary"
              onClick={() => load(undefined, true)}
            >
              <RefreshCw className={busy ? "spin" : ""} size={15} />
              {busy ? "同步中" : "刷新数据"}
            </button>
          </div>
        </header>
        <div className="content">
          {market && (problem || old || market.checks.some((c) => !c.ok)) && (
            <button className="warning" onClick={() => go("数据源")}>
              {old ? "正在查看历史行情快照，持仓仍为当前版本。 " : ""}
              {problem ? "部分行情过期或不可用。 " : ""}
              {market.checks.some((c) => !c.ok) ? "交叉检查超出阈值。 " : ""}
              查看数据源
            </button>
          )}
          {market ? (
            <div className="stack" key={market.id}>
              {active === "市场概览" && <Overview m={market} go={go} />}
              {active === "收益率曲线" && (
                <Curves m={market} showChart={showChart} />
              )}
              {active === "债券库" && <Library m={market} {...props} />}
              {active === "单券定价" && (
                <Pricing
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
              {active === "组合风险" && <Portfolio m={market} {...props} />}
              {active === "外汇套息" && (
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
              {active === "行情 K 线" && (
                <Candles m={market} initial={contract} />
              )}
              {active === "货币基金" && <Funds m={market} {...desk} />}
              {active === "即期换汇" && <Spot m={market} {...desk} />}
              {active === "期货回测" && (
                <Backtest m={market} {...desk} showContract={showChart} />
              )}
              {active === "数据源" && <Sources m={market} />}
            </div>
          ) : (
            <div className="empty">
              <Database size={32} />
              <h2>{busy ? "正在读取行情…" : "尚无行情快照"}</h2>
              <button
                className="primary"
                disabled={busy}
                onClick={() => load(undefined, true)}
              >
                同步公开数据
              </button>
            </div>
          )}
        </div>
      </main>
      {status && (
        <div role="status" className="toast">
          {status}
          <button aria-label="关闭" onClick={() => notify("")}>
            <X size={16} />
          </button>
        </div>
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
