"""No network in the suite. External probes are separate from deterministic tests."""

import json
from datetime import UTC, date, datetime, timedelta

import pytest

from server import quality
from server import rate_data as rd

TODAY = date(2026, 1, 20)
KEY = rd.RATINGS["AAA"]
DAYS = [str(TODAY - timedelta(i)) for i in reversed(range(15))]
S = rd.catalog(True)


def raw(k, dates=DAYS, x=".45"):
    return (
        "observation_date," + k + "\n" + "\n".join(d + "," + x for d in dates)
    ).encode()


@pytest.mark.parametrize("k", [k for k in S if k.startswith("BAML")])
def test_fred_units_and_identity(k):
    s = S[k]
    assert rd.parse(raw(k), k, s.urls[0], s, TODAY)[DAYS[-1]] == (
        0.45 if k.endswith("EY") else 45
    )
    with pytest.raises(ValueError):
        rd.parse(raw("DGS1"), k, s.urls[0], s, TODAY)


def test_missing_not_zero():
    r = raw(KEY).replace(b".45", b".", 1)
    assert DAYS[0] not in rd.parse(r, KEY, S[KEY].urls[0], S[KEY], TODAY)
    for d in [DAYS + [DAYS[-1]], DAYS + ["2026-01-21"]]:
        with pytest.raises(ValueError):
            rd.parse(raw(KEY, d), KEY, S[KEY].urls[0], S[KEY], TODAY)
    for x in ["NaN", "1000"]:
        with pytest.raises(ValueError):
            rd.parse(raw(KEY, x=x), KEY, S[KEY].urls[0], S[KEY], TODAY)


def test_mirror_bp_conversion():
    for k in [KEY, "BAMLH0A0HYM2EY"]:
        s = S[k]
        doc = {
            "id": k,
            "unit": "bps",
            "observations": [
                [
                    int(
                        datetime.fromisoformat(d).replace(tzinfo=UTC).timestamp() * 1000
                    ),
                    635,
                ]
                for d in DAYS
            ],
        }
        assert rd.parse(json.dumps(doc), k, s.urls[1], s, TODAY)[DAYS[-1]] == (
            635 if k == KEY else 6.35
        )
        with pytest.raises(ValueError):
            rd.parse(json.dumps(doc | {"unit": "%"}), k, s.urls[1], s, TODAY)


def test_restore_refill_bad_sources_and_expiry(tmp_path, monkeypatch):
    codes = [KEY, rd.RATINGS["AA"]]
    direct = {rd.FRED + k: raw(k) for k in codes}

    def fetch(k, src, limit, **options):
        url = src[k][1]
        return (direct[url], "digest", "") if url in direct else (b"", None, "blocked")

    monkeypatch.setattr(rd, "fetch_source", fetch)
    direct[rd.FRED + KEY] = raw(KEY, DAYS[:3] + DAYS[4:])
    a = rd.refresh(None, TODAY, tmp_path, True)
    assert a["reports"][KEY]["gaps"] == 1
    direct[rd.FRED + KEY] = raw(KEY)
    b = rd.refresh(a, TODAY, tmp_path, True)
    assert DAYS[3] not in a["series"][KEY] and b["series"][KEY][DAYS[3]] == 45
    assert b["reports"][KEY]["gaps"] == 0
    direct[rd.FRED + KEY] = raw(KEY, DAYS[:-1])
    c = rd.refresh(b, TODAY, tmp_path, True)
    assert c["series"][KEY] == b["series"][KEY] and c["reports"][KEY]["state"] == "缓存"
    assert (
        quality.audit({"rates": b}, TODAY + timedelta(days=9))["rows"]["rates." + KEY][
            "status"
        ]
        == "已过期"
    )
    direct.clear()
    assert rd.refresh(c, TODAY, tmp_path, True)["series"] == b["series"]
    (tmp_path / (KEY + ".csv")).write_bytes(raw(KEY, x="36"))
    local = rd.refresh(c, TODAY, tmp_path, True)
    assert local["series"][KEY][DAYS[-1]] == 36
    assert local["reports"][KEY]["source"] == "本地 CSV"
    assert KEY not in rd.refresh(local, TODAY, tmp_path, False)["series"]


def test_public_opt_in(monkeypatch):
    monkeypatch.setenv("BOND_PUBLIC", "1")
    monkeypatch.delenv("BOND_ICE_ENABLED", raising=False)
    assert not rd.enabled()
    monkeypatch.setenv("BOND_ICE_ENABLED", "1")
    assert rd.enabled()


def test_cross_check_copies_and_reject_disagreement(monkeypatch, tmp_path):
    key = rd.RATINGS["IG"]
    _, tape, csv = S[key].urls
    rows = {
        tape: json.dumps(
            {
                "id": key,
                "unit": "bps",
                "observations": [
                    [
                        int(
                            datetime.fromisoformat(d).replace(tzinfo=UTC).timestamp()
                            * 1000
                        ),
                        45,
                    ]
                    for d in DAYS
                ],
            }
        ).encode(),
        csv: raw(key),
    }

    def fetch(k, src, limit, **options):
        url = src[k][1]
        return (rows[url], "digest", "") if url in rows else (b"", None, "offline")

    monkeypatch.setattr(rd, "fetch_source", fetch)
    old = rd.refresh(None, TODAY, tmp_path, True)
    assert old["reports"][key]["checked"] == len(DAYS)
    assert old["series"][key][DAYS[-1]] == 45
    rows[csv] = raw(key, x="0.46")
    new = rd.refresh(old, TODAY, tmp_path, True)
    assert new["reports"][key]["conflicts"] == len(DAYS)
    assert new["reports"][key]["state"] == "缓存"
    assert new["series"][key] == old["series"][key]
    assert not rd.refresh(None, TODAY, tmp_path, True)["series"][key]


def test_rates_real_yields_and_repo_pairs():
    for k in ["EFFR", "SOFR"]:
        data = json.dumps(
            {
                "refRates": [
                    {"type": k, "effectiveDate": d, "percentRate": 4.25} for d in DAYS
                ]
            }
        )
        assert rd.parse(data, k, S[k].urls[0], S[k], TODAY) == dict.fromkeys(DAYS, 4.25)
    xml = (
        "<feed>"
        + "".join(
            f"<properties><NEW_DATE>{d}T00:00:00</NEW_DATE><TC_5YEAR>1.75</TC_5YEAR></properties>"
            for d in DAYS
        )
        + "</feed>"
    )
    assert rd.parse(xml, "TIPS5", rd.REAL, S["TIPS5"], TODAY) == dict.fromkeys(
        DAYS, 1.75
    )
    raw_csv = "trade_date,key,value\n" + "".join(
        f"{d.replace('-', '')},liquidity.macro.{k}.value,{v}\n"
        for d in DAYS
        for k, v in {"dr007": 1.3, "r007_dr007": -4.5}.items()
    )
    assert rd.parse(
        raw_csv.encode(), "R007", rd.CASH, S["R007"], TODAY
    ) == dict.fromkeys(DAYS, 1.255)
