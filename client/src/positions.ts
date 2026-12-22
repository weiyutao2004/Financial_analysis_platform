type Exposure = { symbol?: string; side: number };
type Leg = Exposure & {
  units?: number;
  price: number;
  margin: number;
  leverage: number;
  floatPnl: number;
};

const keyOf = (p: Exposure) => (p.symbol ?? "") + ":" + p.side;

export function positionCount(positions: Exposure[]) {
  return new Set(positions.map(keyOf)).size;
}

// Always called for one account. A blind exercise has a single anonymous pair.
// Its quote-currency margin and scaled entry price give relative weights
// without requesting the underlying symbol or real units.
export function groupPositions<T extends Leg>(positions: T[]) {
  const groups = new Map<string, T[]>();
  for (const p of positions) {
    const key = keyOf(p);
    const tickets = groups.get(key);
    if (tickets) tickets.push(p);
    else groups.set(key, [p]);
  }
  return Array.from(groups, ([key, tickets]) => {
    let quantity = 0,
      value = 0,
      margin = 0,
      pnl = 0;
    for (const p of tickets) {
      const weight = p.units ?? (p.margin * p.leverage) / p.price;
      quantity += weight;
      value += p.price * weight;
      margin += Math.round(p.margin * 100);
      // Each ticket already includes the appropriate FX conversion and fees.
      pnl += Math.round(p.floatPnl * 100);
    }
    return {
      key,
      side: tickets[0].side,
      tickets,
      price: tickets.length === 1 ? tickets[0].price : value / quantity,
      margin: margin / 100,
      floatPnl: pnl / 100,
    };
  });
}

type LiveLeg = Leg & {
  symbol: string;
  lots: number;
  units: number;
  exitPrice: number;
  stale?: boolean;
  notional: number;
  financing: number;
  fees: number;
};

export function liveGroups<T extends LiveLeg>(positions: T[]) {
  return groupPositions(positions).map((group) => {
    const { tickets } = group;
    const sum = (field: "lots" | "notional" | "financing" | "fees") =>
      tickets.reduce((total, p) => total + Math.round(p[field] * 100), 0) / 100;
    return {
      ...group,
      symbol: tickets[0].symbol,
      exitPrice: tickets[0].exitPrice,
      stale: tickets.some((p) => p.stale),
      lots: sum("lots"),
      notional: sum("notional"),
      financing: sum("financing"),
      fees: sum("fees"),
    };
  });
}
