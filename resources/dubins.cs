// Full 1:1 port of trycua/cua cua-cursor-motion/src/dubins.rs
// Dubins minimum-turning-radius arc-straight-arc path planner.
// Six candidate solutions (LSL, RSR, LSR, RSL, RLR, LRL), shortest wins.
// Exposed to PowerShell through Add-Type.

using System;

public enum SegType { L, R, S }

public struct PathState {
  public double X;
  public double Y;
  public double Heading;
}

public class PlannedPath {
  public double Length;
  public double EndVisualHeading;
  public bool IsLinear;
  public double X0, Y0, Th0, R, Seg1, Seg2, Seg3;
  public SegType[] Types = new SegType[3];
  public double X1, Y1, Th1;

  public PathState Sample(double distance) {
    return IsLinear ? SampleLinear(distance) : SampleDubins(distance);
  }

  PathState SampleLinear(double s) {
    double len = Math.Max(Length, 1.0);
    double u = Math.Min(Math.Max(s / len, 0.0), 1.0);
    double diff = Th1 - Th0;
    while (diff > Math.PI) diff -= 2.0 * Math.PI;
    while (diff < -Math.PI) diff += 2.0 * Math.PI;
    PathState st;
    st.X = X0 + (X1 - X0) * u;
    st.Y = Y0 + (Y1 - Y0) * u;
    st.Heading = Th0 + diff * u;
    return st;
  }

  PathState SampleDubins(double sIn) {
    if (sIn <= 0.0) {
      PathState s0;
      s0.X = X0; s0.Y = Y0; s0.Heading = Th0;
      return s0;
    }
    double r = R;
    double l1 = Seg1 * r;
    double l2 = Seg2 * r;
    double l3 = Seg3 * r;
    double s = Math.Min(sIn, l1 + l2 + l3);

    double x = X0;
    double y = Y0;
    double th = Th0;

    Action<double, SegType> advance = (len, seg) => {
      if (seg == SegType.S) {
        x += Math.Cos(th) * len;
        y += Math.Sin(th) * len;
      } else {
        double dth = (len / r) * (seg == SegType.L ? 1.0 : -1.0);
        double perp = seg == SegType.L ? Math.PI / 2.0 : -Math.PI / 2.0;
        double cx = x + Math.Cos(th + perp) * r;
        double cy = y + Math.Sin(th + perp) * r;
        double ang = Math.Atan2(y - cy, x - cx);
        x = cx + Math.Cos(ang + dth) * r;
        y = cy + Math.Sin(ang + dth) * r;
        th += dth;
      }
    };

    if (s <= l1) {
      advance(s, Types[0]);
      PathState p1; p1.X = x; p1.Y = y; p1.Heading = th; return p1;
    }
    advance(l1, Types[0]);
    if (s <= l1 + l2) {
      advance(s - l1, Types[1]);
      PathState p2; p2.X = x; p2.Y = y; p2.Heading = th; return p2;
    }
    advance(l2, Types[1]);
    advance(s - l1 - l2, Types[2]);
    PathState p3; p3.X = x; p3.Y = y; p3.Heading = th; return p3;
  }
}

public class DubinsSol {
  public double T, P, Q;
  public SegType[] Types = new SegType[3];
  public double Length() { return T + P + Q; }
}

public static class Dubins {
  static double Mod2Pi(double x) {
    double tau = 2.0 * Math.PI;
    double r = x - tau * Math.Floor(x / tau);
    return r < 0.0 ? r + tau : r;
  }

  static DubinsSol LSL(double d, double a, double b) {
    double tmp0 = d + Math.Sin(a) - Math.Sin(b);
    double p2 = 2.0 + d * d - 2.0 * Math.Cos(a - b) + 2.0 * d * (Math.Sin(a) - Math.Sin(b));
    if (p2 < 0.0) return null;
    double tmp1 = Math.Atan2(Math.Cos(b) - Math.Cos(a), tmp0);
    return new DubinsSol {
      T = Mod2Pi(-a + tmp1), P = Math.Sqrt(p2), Q = Mod2Pi(b - tmp1),
      Types = new[] { SegType.L, SegType.S, SegType.L }
    };
  }

  static DubinsSol RSR(double d, double a, double b) {
    double tmp0 = d - Math.Sin(a) + Math.Sin(b);
    double p2 = 2.0 + d * d - 2.0 * Math.Cos(a - b) + 2.0 * d * (Math.Sin(b) - Math.Sin(a));
    if (p2 < 0.0) return null;
    double tmp1 = Math.Atan2(Math.Cos(a) - Math.Cos(b), tmp0);
    return new DubinsSol {
      T = Mod2Pi(a - tmp1), P = Math.Sqrt(p2), Q = Mod2Pi(-b + tmp1),
      Types = new[] { SegType.R, SegType.S, SegType.R }
    };
  }

  static DubinsSol LSR(double d, double a, double b) {
    double p2 = -2.0 + d * d + 2.0 * Math.Cos(a - b) + 2.0 * d * (Math.Sin(a) + Math.Sin(b));
    if (p2 < 0.0) return null;
    double p = Math.Sqrt(p2);
    double tmp1 = Math.Atan2(-(Math.Cos(a) + Math.Cos(b)), d + Math.Sin(a) + Math.Sin(b)) - Math.Atan2(-2.0, p);
    return new DubinsSol {
      T = Mod2Pi(-a + tmp1), P = p, Q = Mod2Pi(-Mod2Pi(b) + tmp1),
      Types = new[] { SegType.L, SegType.S, SegType.R }
    };
  }

  static DubinsSol RSL(double d, double a, double b) {
    double p2 = d * d - 2.0 + 2.0 * Math.Cos(a - b) - 2.0 * d * (Math.Sin(a) + Math.Sin(b));
    if (p2 < 0.0) return null;
    double p = Math.Sqrt(p2);
    double tmp1 = Math.Atan2(Math.Cos(a) + Math.Cos(b), d - Math.Sin(a) - Math.Sin(b)) - Math.Atan2(2.0, p);
    return new DubinsSol {
      T = Mod2Pi(a - tmp1), P = p, Q = Mod2Pi(b - tmp1),
      Types = new[] { SegType.R, SegType.S, SegType.L }
    };
  }

  static DubinsSol RLR(double d, double a, double b) {
    double tmp = (6.0 - d * d + 2.0 * Math.Cos(a - b) + 2.0 * d * (Math.Sin(a) - Math.Sin(b))) / 8.0;
    if (Math.Abs(tmp) > 1.0) return null;
    double p = Mod2Pi(2.0 * Math.PI - Math.Acos(tmp));
    double t = Mod2Pi(a - Math.Atan2(Math.Cos(a) - Math.Cos(b), d - Math.Sin(a) + Math.Sin(b)) + p / 2.0);
    return new DubinsSol {
      T = t, P = p, Q = Mod2Pi(a - b - t + p),
      Types = new[] { SegType.R, SegType.L, SegType.R }
    };
  }

  static DubinsSol LRL(double d, double a, double b) {
    double tmp = (6.0 - d * d + 2.0 * Math.Cos(a - b) + 2.0 * d * (Math.Sin(b) - Math.Sin(a))) / 8.0;
    if (Math.Abs(tmp) > 1.0) return null;
    double p = Mod2Pi(2.0 * Math.PI - Math.Acos(tmp));
    double t = Mod2Pi(-a + Math.Atan2(-Math.Cos(a) + Math.Cos(b), d + Math.Sin(a) - Math.Sin(b)) + p / 2.0);
    return new DubinsSol {
      T = t, P = p, Q = Mod2Pi(Mod2Pi(b) - a - t + p),
      Types = new[] { SegType.L, SegType.R, SegType.L }
    };
  }

  /// Plan a Dubins path; falls back to a straight line when the poses are too close.
  public static PlannedPath Plan(
    double x0, double y0, double th0,
    double x1, double y1, double th1,
    double endVisualHeading, double turnRadius) {

    double r = Math.Max(turnRadius, 1.0);
    double dx = x1 - x0;
    double dy = y1 - y0;
    double dDist = Math.Sqrt(dx * dx + dy * dy);

    if (dDist >= 0.5) {
      double d = dDist / r;
      double theta = Mod2Pi(Math.Atan2(dy, dx));
      double a = Mod2Pi(th0 - theta);
      double b = Mod2Pi(th1 - theta);

      Func<double, double, double, DubinsSol>[] solvers = { LSL, RSR, LSR, RSL, RLR, LRL };
      double bestLen = double.PositiveInfinity;
      DubinsSol best = null;
      foreach (var solver in solvers) {
        var sol = solver(d, a, b);
        if (sol == null) continue;
        double len = sol.Length();
        if (!double.IsInfinity(len) && len >= 0.0 && len < bestLen) {
          bestLen = len;
          best = sol;
        }
      }

      if (best != null) {
        return new PlannedPath {
          Length = (best.T + best.P + best.Q) * r,
          EndVisualHeading = endVisualHeading,
          IsLinear = false,
          X0 = x0, Y0 = y0, Th0 = th0, R = r,
          Seg1 = best.T, Seg2 = best.P, Seg3 = best.Q,
          Types = best.Types,
          X1 = x1, Y1 = y1, Th1 = th1
        };
      }
    }

    // Linear fallback (same as the Rust reference).
    double dist = Math.Max(Math.Sqrt(dx * dx + dy * dy), 1.0);
    return new PlannedPath {
      Length = dist,
      EndVisualHeading = endVisualHeading,
      IsLinear = true,
      X0 = x0, Y0 = y0, Th0 = th0, R = r,
      Seg1 = 0.0, Seg2 = 0.0, Seg3 = 0.0,
      Types = new[] { SegType.S, SegType.S, SegType.S },
      X1 = x1, Y1 = y1, Th1 = th1
    };
  }
}
