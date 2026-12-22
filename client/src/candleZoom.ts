import type { ECharts } from "echarts/core";

export type ZoomRange = { start: number; end: number };
export const candleInside = "candle-inside";

export function latestRange(length: number, visible: number): ZoomRange {
  return {
    start: length > visible ? (100 * (length - visible)) / (length - 1) : 0,
    end: 100,
  };
}

// Inside zoom and horizontal pan arrive on the same ECharts event. A pan
// retains the span. Slider handles always specify an explicit interval.
export function anchorZoom(
  previous: ZoomRange,
  next: ZoomRange,
  inside: boolean,
): ZoomRange {
  const width = next.end - next.start;
  if (
    inside &&
    previous.end >= 100 - 1e-6 &&
    next.end < 100 &&
    Math.abs(previous.end - previous.start - width) > 1e-6
  ) {
    return { start: Math.max(0, 100 - width), end: 100 };
  }
  return next;
}

type Change = ZoomRange & { dataZoomId?: string };
export function followLatest(
  chart: ECharts,
  initial: ZoomRange,
  remember?: (range: ZoomRange) => void,
) {
  let previous = initial;
  const handle = (raw: unknown) => {
    const event = raw as Change & { batch?: Change[] };
    const { start, end, dataZoomId } = event.batch?.[0] ?? event;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    const next = { start, end };
    previous = anchorZoom(previous, next, dataZoomId === candleInside);
    remember?.(previous);
    if (previous !== next) {
      chart.dispatchAction(
        { type: "dataZoom", dataZoomId, ...previous },
        { silent: true },
      );
    }
  };
  chart.on("datazoom", handle);
  return () => {
    chart.off("datazoom", handle);
  };
}
