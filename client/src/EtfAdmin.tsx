import { useEffect, useState } from "react";
import { api, download, Panel, Field, time } from "./common";
import {
  BarExport,
  Grid,
  productOptions,
  useGet,
  type Directory,
  type Details,
} from "./EtfShared";

type Settings = { enabled: boolean; hour: number; codes: string[] };
type Status = Directory & {
  settings: Settings;
  busy: boolean;
  failure?: string;
  nextRun?: string;
  changed?: number;
};
const columns =
  "code,date,open,high,low,close,volume,amount,cash,pay,split,nav,shares,duration,convexity,ytm,rating,sector,published,index_tr".split(
    ",",
  );
export function EtfAdmin() {
  const [obj, set] = useState<Status>(),
    [cfg, edit] = useState<Settings>(),
    [msg, note] = useState(""),
    [busy, lock] = useState(false),
    [code, pick] = useState("511090"),
    [file, upload] = useState<File>(),
    [tick, reload] = useState(0);
  const [archive, setArchive] = useState("");
  const version = obj?.quotes[code]?.version;
  const detail = useGet<Details>(
    version ? "admin/etf/" + code + "/" + version : "",
  );
  useEffect(() => {
    let active = true,
      t: number;
    async function load() {
      try {
        const res = await api<Status>("admin/etf");
        if (!active) return;
        set(res);
        edit((prev) => prev ?? res.settings);
        if (res.busy) t = window.setTimeout(load, 1800);
      } catch (e) {
        if (active) note((e as Error).message);
      }
    }
    void load();
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [tick]);
  async function send(action: string) {
    lock(true);
    note("");
    try {
      if (action === "import") await api("admin/etf/" + code + "/import", file);
      else
        await api(
          "admin/etf" + (action === "run" ? "/run" : ""),
          cfg,
          action === "run" ? "POST" : "PUT",
        );
      note(
        action === "import"
          ? "导入完成"
          : action === "save"
            ? "设置已保存"
            : "已提交更新任务",
      );
      reload((n) => n + 1);
    } catch (e) {
      note((e as Error).message);
    } finally {
      lock(false);
    }
  }
  if (!obj || !cfg)
    return (
      <button onClick={() => reload((n) => n + 1)}>
        {msg || "正在读取目录…"}
      </button>
    );
  const disabled = busy || obj.busy,
    all = Object.keys(obj.catalog).sort();
  const select = (codes: string[]) => edit({ ...cfg, codes });
  return (
    <div className="et stack">
      <Panel
        title="债券 ETF 数据维护"
        actions={
          <>
            <button onClick={() => reload((n) => n + 1)}>刷新状态</button>
            <button disabled={disabled} onClick={() => send("save")}>
              保存维护设置
            </button>
            <button
              className="primary"
              onClick={() => send("run")}
              disabled={disabled || !cfg.codes.length}
            >
              {obj.busy ? "正在更新…" : "保存并立即执行"}
            </button>
          </>
        }
      >
        <div className="et-row">
          <label className="et-check">
            <input
              type="checkbox"
              checked={cfg.enabled}
              onChange={(e) => edit({ ...cfg, enabled: e.target.checked })}
            />
            每日自动更新
          </label>
          <Field
            title="北京时间 · 整点"
            min={0}
            max={23}
            value={cfg.hour}
            onChange={(hour) => edit({ ...cfg, hour })}
          />
          <span>
            已选 {cfg.codes.length} / {all.length}
          </span>
          <button onClick={() => select(all)}>全选</button>
          <button onClick={() => select([])}>清空</button>
          {["利率债", "信用债", "可转债"].map((group) => (
            <button
              key={group}
              onClick={() =>
                select(all.filter((c) => obj.catalog[c].group === group))
              }
            >
              {group}
            </button>
          ))}
        </div>
        <p>
          目录 {obj.stamp} · 上次执行 {obj.last ? time(obj.last) : "—"} · 新版本{" "}
          {obj.changed ?? 0} · 待检查 {Object.keys(obj.errors).length} ·
          下次执行 {cfg.enabled && obj.nextRun ? time(obj.nextRun) : "—"}
        </p>
        <p>
          来源为易方达目录副本、etf-board 日线及交易所份额副本。首批每只最多约
          500
          根日线，后续合并更新。失败保留已有数据，开启自动维护后每小时重试。请先确认数据使用权限。
        </p>
        {(msg || obj.failure || obj.notes.length > 0) && (
          <div className="strategy-info">
            {[msg, obj.failure, ...obj.notes].filter(Boolean).join(" · ")}
          </div>
        )}
        <Grid
          headers={[
            "维护",
            "名称",
            "分类",
            "最新日",
            "日线数",
            "待核天数",
            "份额",
            "来源",
            "数据状态",
          ]}
          rows={all.map((c) => {
            const q = obj.quotes[c],
              r = obj.catalog[c];
            return [
              <label className="et-check">
                <input
                  type="checkbox"
                  checked={cfg.codes.includes(c)}
                  onChange={(e) =>
                    select(
                      e.target.checked
                        ? [...cfg.codes, c]
                        : cfg.codes.filter((k) => k !== c),
                    )
                  }
                />
                {c}
              </label>,
              <button
                onClick={() => {
                  pick(c);
                  upload(undefined);
                  document.getElementById("et-audit")?.scrollIntoView();
                }}
              >
                {r.name}
              </button>,
              r.group,
              q?.last ?? "—",
              q?.count ?? 0,
              q?.flags ?? "—",
              q?.shares ?? "—",
              q?.source ?? "—",
              obj.errors[c] ?? (q ? "已入库" : "未下载"),
            ];
          })}
        />
      </Panel>
      <div id="et-audit">
        {archive && <div className="strategy-info">{archive}</div>}
        <Panel
          title="数据核对与补录"
          actions={
            <>
              <button onClick={() => download("ETF-template", [columns])}>
                下载 CSV 模板
              </button>
              {detail.value && (
                <button
                  disabled={disabled}
                  onClick={async () => {
                    lock(true);
                    setArchive("");
                    try {
                      const r = await api<{ count: number; matched: number }>(
                        "admin/etf/" + code + "/research-history",
                        {},
                      );
                      setArchive(
                        code +
                          " · " +
                          r.count +
                          " 条复权档案 · 核对 " +
                          r.matched +
                          " 条相邻收益，仅供训练",
                      );
                    } catch (e) {
                      setArchive((e as Error).message);
                    } finally {
                      lock(false);
                    }
                  }}
                >
                  导入长期研究档案
                </button>
              )}
              {detail.value && (
                <BarExport code={code} rows={detail.value.bars} />
              )}
            </>
          }
        >
          <div className="et-row">
            <select
              value={code}
              onChange={(e) => {
                pick(e.target.value);
                upload(undefined);
              }}
            >
              {productOptions(obj, true)}
            </select>
            <input
              key={code}
              type="file"
              accept=".csv"
              onChange={(e) => upload(e.target.files?.[0])}
            />
            <button disabled={!file || disabled} onClick={() => send("import")}>
              合并导入
            </button>
          </div>
          <p>
            每个文件仅一个代码，日期为 YYYY-MM-DD。新增行情须包含未复权
            OHLC、成交份数及金额（元）。已有日期可仅补录每份现金、到账日和份额倍率，核实无事件才填写
            0、空、1。净值、份额及持仓披露可选。导入后生成独立版本。
          </p>
          <p>
            {msg}　{detail.error}　版本 {version ?? "—"}　SHA-256{" "}
            {obj.quotes[code]?.hash}
          </p>
          {detail.value && (
            <>
              <p>参考日历缺日　{detail.value.gaps.join("、") || "—"}</p>
              <Grid
                headers={[
                  "日期",
                  "收盘",
                  "因子",
                  "每份分红",
                  "到账",
                  "份额倍率",
                  "提示",
                ]}
                rows={detail.value.bars
                  .filter((b) => b.flags.length || b.dividend || b.units !== 1)
                  .map((b) => [
                    b.d,
                    b.c,
                    b.f,
                    b.dividend,
                    b.pay ?? "—",
                    b.units,
                    b.flags.join("、") || "已补录",
                  ])}
              />
            </>
          )}
        </Panel>
      </div>
    </div>
  );
}
