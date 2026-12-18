import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, Eye, Search, X } from "lucide-react";
import { download, time, type Market } from "./common";
import { matches, sourceData, type Scope, type SourceData } from "./sourceData";
import "./sources.css";

const pageSize = 50;

function Preview({
  m,
  name,
  data,
  save,
  close,
}: {
  m: Market;
  name: string;
  data: SourceData;
  save: (data: SourceData["rows"]) => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, search] = useState("");
  const [page, select] = useState(0);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const rows = useMemo(() => matches(data.rows, text), [data, text]);
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const first = page * pageSize;
  const pageRows = rows.slice(first, first + pageSize);
  return createPortal(
    <dialog
      className="source-preview"
      ref={dialog}
      aria-label={name + " · 快照数据"}
      onClose={close}
    >
      <div className="toolbar">
        <h2>{name}</h2>
        <button
          className="text"
          title="关闭预览"
          aria-label="关闭预览"
          onClick={() => dialog.current?.close()}
        >
          <X size={19} />
        </button>
      </div>
      <div className="source-meta">
        <span>
          快照 #{m.id} · {time(m.asof)} 采集
        </span>
        <span>
          {data.rows.at(-1)?.[0]} 至 {data.rows[0][0]}
        </span>
        <span>共 {data.rows.length} 条</span>
      </div>
      <div className="toolbar">
        <div className="search">
          <Search size={16} />
          <input
            type="search"
            aria-label="搜索快照数据"
            placeholder="搜索日期、代码或数值"
            value={text}
            onChange={(e) => {
              search(e.target.value);
              select(0);
            }}
          />
        </div>
        <button
          className="primary"
          disabled={!total}
          onClick={() => save(rows)}
        >
          <Download size={15} />
          {text.trim() ? "导出筛选结果" : "导出全部 CSV"}（{total}）
        </button>
      </div>
      <div className="scroll source-observations" key={page + "-" + text}>
        <table>
          <thead>
            <tr>
              {data.columns.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((r, i) => (
              <tr key={i}>
                {r.map((v, j) => (
                  <td key={j}>{v ?? "—"}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {!total && <p>没有符合条件的记录。</p>}
      </div>
      <div className="toolbar">
        <span className="muted" aria-live="polite">
          {total
            ? "第 " +
              (first + 1) +
              "–" +
              (first + pageRows.length) +
              " 条，共 " +
              total +
              " 条"
            : "0 条"}
        </span>
        <div className="tools">
          <button disabled={!page} onClick={() => select(page - 1)}>
            上一页
          </button>
          {page + 1} / {pages}
          <button disabled={page + 1 >= pages} onClick={() => select(page + 1)}>
            下一页
          </button>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

export function SourceActions({
  m,
  scope,
  code,
  name,
  count,
}: {
  m: Market;
  scope: Scope;
  code: string;
  name: string;
  count: number;
}) {
  const [preview, open] = useState(false);
  const data = useMemo(() => sourceData(m, scope, code), [m, scope, code]);
  if (!data.rows.length)
    return <span className="muted">{count ? "快照未留存" : "暂无数据"}</span>;
  const save = (rows: SourceData["rows"]) => {
    const filename =
      name.replace(/[\\/:*?"<>|]/g, "-") +
      "-快照" +
      m.id +
      (rows.length === data.rows.length ? "" : "-筛选");
    download(filename, [data.columns, ...rows]);
  };
  return (
    <>
      <div className="source-actions">
        <button
          className="text"
          title={"查看 " + name}
          aria-label={"查看 " + name}
          onClick={() => open(true)}
        >
          <Eye size={14} />
          查看
        </button>
        <button
          className="text"
          title={"导出 " + name + " CSV"}
          aria-label={"导出 " + name + " CSV"}
          onClick={() => save(data.rows)}
        >
          <Download size={14} />
          导出
        </button>
      </div>
      {count !== data.rows.length && (
        <small>快照留存 {data.rows.length} 条</small>
      )}
      {preview && (
        <Preview
          m={m}
          name={name}
          data={data}
          save={save}
          close={() => open(false)}
        />
      )}
    </>
  );
}
