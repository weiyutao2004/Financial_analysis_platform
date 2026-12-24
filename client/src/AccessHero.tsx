import { memo } from "react";
import { tr } from "./i18n";
import "./access.css";

// Decorative wireframe, generated locally without fetching any market data.
function point(t: number, z: number) {
  const x = t * 1020 - 55 - 90 * z;
  const y =
    285 +
    205 * z -
    142 * t -
    146 * Math.exp(-(((t - 0.69 - 0.13 * z) / 0.16) ** 2)) * (1 - 0.3 * z) +
    52 * Math.sin(t * 9.5 + 2.6 * z) -
    51 * Math.cos(5 * z + 7 * t);
  return [x.toFixed(1), y.toFixed(1)];
}
const Surface = memo(function Surface() {
  const lines = Array.from(
    { length: 55 },
    (_, j) =>
      "M" +
      Array.from({ length: 151 }, (_, i) => point(i / 150, j / 54)).join("L"),
  );
  return (
    <svg
      className="access-surface"
      viewBox="0 0 800 510"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="tint">
          <stop stopColor="#0ad5b0" />
          <stop offset=".47" stopColor="#6cfcd7" />
          <stop offset="1" stopColor="#75d1ff" />
        </linearGradient>
        <linearGradient id="shade" x1="0" x2="0" y1="0" y2="1">
          <stop stopColor="#26edc8" stopOpacity=".28" />
          <stop offset="1" stopColor="#00655e" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={lines[0] + "L970,510L-70,510Z"} fill="url(#shade)" />
      <g fill="none" stroke="url(#tint)">
        {lines.map((d, j) => (
          <path
            key={j}
            d={d}
            strokeWidth={j === 16 ? 2.3 : 0.95}
            opacity={
              j === 16 ? 0.98 : 0.1 + 0.51 * Math.sin((Math.PI * (j + 7)) / 62)
            }
          />
        ))}
      </g>
      <g fill="none" stroke="#a0edfd" opacity=".17" strokeWidth=".7">
        {Array.from({ length: 61 }, (_, i) => (
          <path
            key={i}
            d={"M" + lines.map((_, j) => point(i / 60, j / 54)).join("L")}
          />
        ))}
      </g>
      {[0.18, 0.31, 0.45, 0.6, 0.715, 0.82].map((t) => {
        const [x, y] = point(t, 16 / 54);
        return (
          <g key={t}>
            <path
              d={"M" + x + "," + y + "V476"}
              stroke="#adeee5"
              strokeDasharray="3 6"
              opacity=".32"
            />
            <circle cx={x} cy={y} r="8" fill="#7dfcd8" opacity=".18" />
            <circle cx={x} cy={y} r="3.5" fill="#d7fff4" />
          </g>
        );
      })}
    </svg>
  );
});
export function AccessHero() {
  return (
    <div className="access-hero">
      <Surface />
      <div className="access-brand">
        <img src="/logo.svg" alt="" />
        <div>
          {tr("衡川研究")}
          <small>HENGCHUAN RESEARCH</small>
        </div>
      </div>
      <div className="access-head">
        <span>RATES &amp; FX</span>
        <h1>{tr("利率与汇率研究")}</h1>
        <p>{tr("市场行情　·　策略研究　·　模拟交易")}</p>
      </div>
      <div className="access-caption">
        <span>FIG. 01　 /　 YIELD SURFACE</span>
        {tr("利率期限结构示意")}
      </div>
    </div>
  );
}
