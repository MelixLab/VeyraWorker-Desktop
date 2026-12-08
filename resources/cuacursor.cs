// The real Cua cursor geometry, ported 1:1 from
// trycua/cua cursor-overlay/assets/build_default_theme.py
//
//   HOTSPOT = (55, 30), UPRIGHT_DEGREES = 20
//   DART_OUTLINE = 8 vertices with bezier tangents
//   glow = 8 stroked copies, widths 44/36/29/23/18/14/10/7
//   body = fill(BLUE) + stroke(WHITE, 5)
//
// Vertices are emitted relative to the hotspot so the caller can treat (0,0)
// as the cursor's anchor point.
//
// Upstream is MIT licensed:
//   MIT License
//   Copyright (c) 2025 Cua AI, Inc.
//   https://github.com/trycua/cua/blob/main/LICENSE.md
// The MIT terms require this notice to travel with copies of the geometry.

using System;
using System.Drawing;
using System.Drawing.Drawing2D;

public static class CuaCursor {
  public const float HotspotX = 55f;
  public const float HotspotY = 30f;
  public const float UprightDeg = 20f;

  // x, y, tangent-in (x,y), tangent-out (x,y) -- straight from the generator
  static readonly float[,] Raw = new float[,] {
    {  55,  30,    0,   0,   -7,  -2 },
    {  43,  41,   -1,  -8,    0,   0 },
    {  64,  98,    0,   0,    3,   8 },
    {  77,  99,   -4,   7,    0,   0 },
    {  86,  79,    0,   0,    2,  -4 },
    {  95,  70,   -4,   2,    0,   0 },
    { 108,  63,    0,   0,    7,  -4 },
    { 107,  50,    7,   3,    0,   0 },
  };

  // Rotate the dart clockwise about the hotspot so its left edge stands
  // vertical, exactly like UPRIGHT_DEGREES in the generator.
  public static PointF[] BuildOutline() {
    double rad = UprightDeg * Math.PI / 180.0;
    double cos = Math.Cos(rad);
    double sin = Math.Sin(rad);
    int n = Raw.GetLength(0);
    PointF[] pts = new PointF[n];
    for (int i = 0; i < n; i++) {
      double vx = Raw[i, 0] - HotspotX;
      double vy = Raw[i, 1] - HotspotY;
      pts[i] = new PointF((float)(vx * cos - vy * sin), (float)(vx * sin + vy * cos));
    }
    return pts;
  }

  public static readonly float[] GlowWidths = { 44, 36, 29, 23, 18, 14, 10, 7 };
  public static readonly float[] GlowOpacities = { 2.0f, 2.4f, 3.0f, 3.8f, 4.8f, 6.0f, 7.5f, 9.5f };
  public const float BodyOutline = 5f;

  /// Paint the cursor at `hotspot`: glow stack, white outline, blue fill.
  public static void Paint(Graphics g, PointF hotspot, float scale, Color fill) {
    PointF[] outline = BuildOutline();

    Matrix saved = g.Transform;
    g.TranslateTransform(hotspot.X, hotspot.Y);
    g.ScaleTransform(scale, scale);
    g.SmoothingMode = SmoothingMode.AntiAlias;

    using (GraphicsPath path = new GraphicsPath()) {
      path.AddPolygon(outline);
      path.CloseFigure();

      // The generator's opacities are percent-scale (2.0 .. 9.5). Each of the
      // eight stacked strokes is wide and nearly transparent; together they
      // read as a soft blue halo, brightest right against the body.
      for (int i = 0; i < GlowWidths.Length; i++) {
        int a = (int)Math.Round(GlowOpacities[i] / 100.0 * 255.0 * 2.6);
        if (a > 255) a = 255;
        if (a <= 0) continue;
        using (Pen p = new Pen(Color.FromArgb(a, fill.R, fill.G, fill.B), GlowWidths[i])) {
          p.LineJoin = LineJoin.Round;
          g.DrawPath(p, path);
        }
      }

      using (Pen white = new Pen(Color.FromArgb(255, 255, 255, 255), BodyOutline)) {
        white.LineJoin = LineJoin.Round;
        g.DrawPath(white, path);
      }
      using (SolidBrush brush = new SolidBrush(fill)) {
        g.FillPath(brush, path);
      }
    }

    g.Transform = saved;
  }
}