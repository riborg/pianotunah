#!/usr/bin/env python3
"""Compare two partial models against the partials a piano file holds (issue #38).

Reads `partialHz` ({key: {n: Hz}}, saved by a survey or Measure B since v1.15.1)
from one or more piano files and fits, per key, with the fundamental free:

  square  f_n = n f1 sqrt((1 + B n^2) / (1 + B))     (the app's partialFactor)
  scott   offset_n = c (a_n - 1) cents over n f1, with TuneLab's table
          a = 1, 4, 8.45, 13.18, 19.72, 27.27, 35.53, 46.25 (partials 1-8)

For a fair comparison both models use partials 2-8 only, since the table ends
at 8. Residuals are in cents (measured minus model).

    python3 tools/partial_models.py data/<id>.json [more files]
    python3 tools/partial_models.py --selftest
"""
import json
import math
import sys

A = [1, 4, 8.45, 13.18, 19.72, 27.27, 35.53, 46.25]
NMAX = len(A)
FOCUS = (3, 4, 6)


def cents_over_harmonic(n, hz):
    return 1200 * math.log2(hz / n)


def fit_linear(ns, ys, xs):
    """y = g + c x by least squares. Returns g, c."""
    m = len(ns)
    mx = sum(xs) / m
    my = sum(ys) / m
    sxx = sum((x - mx) ** 2 for x in xs)
    c = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sxx if sxx else 0.0
    return my - c * mx, c


def square_x(n, B):
    # cents of n*f1*sqrt((1+B n^2)/(1+B)) over n*f1, minus the part that is a
    # constant (absorbed in g); here g is solved linearly, so use the full term.
    return 600 * math.log2((1 + B * n * n) / (1 + B))


def residuals_square(pts):
    """Fit B by golden-section search on log10 B; g is linear. Returns (B, res)."""
    ns = [n for n, _ in pts]
    ys = [cents_over_harmonic(n, hz) for n, hz in pts]

    def sse(logB):
        B = 10 ** logB
        xs = [square_x(n, B) for n in ns]
        g = sum(y - x for x, y in zip(xs, ys)) / len(ns)
        return sum((y - g - x) ** 2 for x, y in zip(xs, ys)), g

    lo, hi = -6.0, -1.0
    r = (math.sqrt(5) - 1) / 2
    a, b = hi - r * (hi - lo), lo + r * (hi - lo)
    fa, fb = sse(a)[0], sse(b)[0]
    for _ in range(80):
        if fa < fb:
            hi, b, fb = b, a, fa
            a = hi - r * (hi - lo)
            fa = sse(a)[0]
        else:
            lo, a, fa = a, b, fb
            b = lo + r * (hi - lo)
            fb = sse(b)[0]
    logB = (lo + hi) / 2
    _, g = sse(logB)
    B = 10 ** logB
    return B, {n: y - g - square_x(n, B) for n, y in zip(ns, ys)}


def residuals_scott(pts):
    ns = [n for n, _ in pts]
    ys = [cents_over_harmonic(n, hz) for n, hz in pts]
    xs = [A[n - 1] - 1 for n in ns]
    g, c = fit_linear(ns, ys, xs)
    return c, {n: y - g - c * x for n, y, x in zip(ns, ys, xs)}


def key_points(entry):
    pts = sorted((int(n), float(hz)) for n, hz in entry.items())
    return [(n, hz) for n, hz in pts if 2 <= n <= NMAX and hz > 0]


def rms(res):
    return math.sqrt(sum(v * v for v in res.values()) / len(res))


def analyse(partial_hz, label=""):
    rows = []
    for key in sorted(partial_hz, key=lambda k: int(k)):
        pts = key_points(partial_hz[key])
        if len(pts) < 4:  # 2 parameters; fewer than 4 points says little
            continue
        B, rs = residuals_square(pts)
        c, rc = residuals_scott(pts)
        rows.append((int(key), len(pts), B, rms(rs), rms(rc), rs, rc))
    if not rows:
        print(f"{label}: no key with at least 4 partials in 2-{NMAX}; survey again with v1.15.1 or later")
        return rows
    print(f"\n{label}")
    head = "key  n        B   rms sq  rms sc  | " + "  ".join(f"p{n} sq/sc" for n in FOCUS)
    print(head)
    for key, m, B, a, b, rs, rc in rows:
        foc = "  ".join(
            f"{rs[n]:+5.2f}/{rc[n]:+5.2f}" if n in rs else "      -    " for n in FOCUS
        )
        print(f"{key:>3}  {m}  {B:.2e}  {a:6.2f}  {b:6.2f}  | {foc}")
    sq = math.sqrt(sum(r[3] ** 2 for r in rows) / len(rows))
    sc = math.sqrt(sum(r[4] ** 2 for r in rows) / len(rows))
    better = sum(1 for r in rows if r[4] < r[3])
    print(f"keys {len(rows)}; rms over keys: square {sq:.2f} c, scott {sc:.2f} c; scott better on {better}")
    for n in FOCUS:
        v = [(r[5][n], r[6][n]) for r in rows if n in r[5]]
        if v:
            print(
                f"  partial {n}: mean residual square {sum(a for a, _ in v) / len(v):+.2f} c, "
                f"scott {sum(b for _, b in v) / len(v):+.2f} c ({len(v)} keys)"
            )
    return rows


def synth(model, B=4e-4, c=0.05, f1=220.0):
    out = {}
    for n in range(1, NMAX + 1):
        if model == "square":
            hz = n * f1 * math.sqrt((1 + B * n * n) / (1 + B))
        else:
            hz = n * f1 * 2 ** (c * (A[n - 1] - 1) / 1200)
        out[str(n)] = hz
    return out


def selftest():
    ok = True
    for model in ("square", "scott"):
        rows = analyse({"57": synth(model), "60": synth(model, f1=261.6)}, f"selftest {model}")
        right = rows[0][3] if model == "square" else rows[0][4]
        wrong = rows[0][4] if model == "square" else rows[0][3]
        good = right < 1e-3 and wrong > 10 * right
        print("ok" if good else "FAIL", model)
        ok &= good
    sys.exit(0 if ok else 1)


def main(argv):
    if argv == ["--selftest"]:
        selftest()
    if not argv:
        print(__doc__)
        sys.exit(2)
    for path in argv:
        with open(path) as f:
            d = json.load(f)
        ph = d.get("partialHz") or {}
        if not ph:
            print(f"{d.get('name', path)}: no partialHz (measured before v1.15.1)")
            continue
        analyse(ph, d.get("name", path))


if __name__ == "__main__":
    main(sys.argv[1:])
