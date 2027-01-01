# Real desktop input for the Team page's desktop rehearsal (desktop.cjs): Windows' own answer to "what is at this
# point of the window" (WM_NCHITTEST: the page, the title bar that moves the window, or one of Windows' controls), and
# mouse and keyboard input injected as a person's is (SendInput), so that it passes the same hit-test a real press does.
#
# It reads one JSON request a line from standard input and writes one JSON answer a line. Every request names the
# window (hwnd). A press is made only where that window is what is under the point, and keys are sent only while it is
# the foreground window: otherwise nothing is injected and the answer says why. Nothing here reads or changes any
# other window, and the screen is read only where this window is all that shows there.
$ErrorActionPreference = "Stop"
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;

public static class Desk {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] public struct U { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public U u; }

  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);

  const uint MOVE = 0x0001, DOWN = 0x0002, UP = 0x0004, ABSOLUTE = 0x8000, VIRTUALDESK = 0x4000;
  const uint KEYUP = 0x0002, UNICODE = 0x0004;

  public static void Aware() { SetProcessDpiAwarenessContext(new IntPtr(-4)); }

  /** WM_NCHITTEST, as Windows asks it before it delivers a press: 1 the page, 2 the title bar, 8 minimize, 9 maximize, 20 close. */
  public static int Hit(IntPtr h, int x, int y) {
    return (int)SendMessage(h, 0x0084, IntPtr.Zero, new IntPtr((y << 16) | (x & 0xFFFF)));
  }
  /** Whether the window is what is under the point: no other window covers it there. */
  public static bool Over(IntPtr h, int x, int y) {
    POINT p; p.X = x; p.Y = y;
    return GetAncestor(WindowFromPoint(p), 2) == h;
  }
  public static bool Front(IntPtr h) { return GetForegroundWindow() == h; }
  public static int[] Cursor() { POINT p; GetCursorPos(out p); return new int[] { p.X, p.Y }; }
  public static void Restore(int x, int y) { SetCursorPos(x, y); }
  public static int[] Rect(IntPtr h) { RECT r; GetWindowRect(h, out r); return new int[] { r.L, r.T, r.R, r.B }; }

  static INPUT Mouse(int x, int y, uint flags) {
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    INPUT i = new INPUT(); i.type = 0;
    i.u.mi.dx = (int)Math.Round((x - vx) * 65535.0 / (vw - 1));
    i.u.mi.dy = (int)Math.Round((y - vy) * 65535.0 / (vh - 1));
    i.u.mi.dwFlags = flags | MOVE | ABSOLUTE | VIRTUALDESK;
    return i;
  }
  static void Send(params INPUT[] inputs) {
    if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))) != inputs.Length) throw new Exception("Windows took no input.");
  }
  /** The pointer goes there and presses, in one injection: nothing a person does meanwhile comes between. */
  public static void Click(int x, int y, int times) {
    for (int n = 0; n < times; n++) { Send(Mouse(x, y, 0), Mouse(x, y, DOWN), Mouse(x, y, UP)); Thread.Sleep(60); }
  }
  public static void Drag(int x, int y, int toX, int toY) {
    Send(Mouse(x, y, 0), Mouse(x, y, DOWN));
    for (int step = 1; step <= 12; step++) { Thread.Sleep(25); Send(Mouse(x + (toX - x) * step / 12, y + (toY - y) * step / 12, 0)); }
    Thread.Sleep(80);
    Send(Mouse(toX, toY, UP));
  }
  static INPUT Key(ushort vk, ushort scan, uint flags) {
    INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i;
  }
  public static void Text(string text) {
    foreach (char c in text) { Send(Key(0, c, UNICODE), Key(0, c, UNICODE | KEYUP)); Thread.Sleep(12); }
  }
  /** One key by its virtual-key code, with Shift held where asked. */
  public static void Press(int vk, bool shift, bool ctrl) {
    if (ctrl) Send(Key(0x11, 0, 0));
    if (shift) Send(Key(0x10, 0, 0));
    Send(Key((ushort)vk, 0, 0), Key((ushort)vk, 0, KEYUP));
    if (shift) Send(Key(0x10, 0, KEYUP));
    if (ctrl) Send(Key(0x11, 0, KEYUP));
  }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUT { public uint size; public uint time; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUT info);
  /** How long ago anything was last pressed or moved on this desktop, in milliseconds. */
  public static long Idle() {
    LASTINPUT info = new LASTINPUT(); info.size = (uint)Marshal.SizeOf(typeof(LASTINPUT));
    GetLastInputInfo(ref info);
    return (long)unchecked((uint)Environment.TickCount - info.time);
  }
  /** Whether all of the window shows: its middle and a point inside each corner are its own. */
  public static bool Shown(IntPtr h) {
    RECT r; GetWindowRect(h, out r);
    int[] xs = { r.L + 24, (r.L + r.R) / 2, r.R - 24 }, ys = { r.T + 24, (r.T + r.B) / 2, r.B - 24 };
    foreach (int x in xs) foreach (int y in ys) if (!Over(h, x, y)) return false;
    return true;
  }
  /** The window as the screen shows it, Windows' own controls included. Never a picture of another window. */
  public static void Shot(IntPtr h, string file) {
    if (!Shown(h)) throw new Exception("Another window covers this one.");
    RECT r; GetWindowRect(h, out r);
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    int l = Math.Max(r.L, vx), t = Math.Max(r.T, vy), w = Math.Min(r.R, vx + vw) - l, hh = Math.Min(r.B, vy + vh) - t;
    using (Bitmap b = new Bitmap(w, hh)) {
      using (Graphics g = Graphics.FromImage(b)) g.CopyFromScreen(l, t, 0, 0, new Size(w, hh));
      b.Save(file, ImageFormat.Png);
    }
  }
}
"@
[Desk]::Aware()
[Console]::Out.WriteLine('{"ready":true}')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line.Trim() -eq "") { continue }
  $answer = @{ ok = $true }
  try {
    $r = $line | ConvertFrom-Json
    $h = [IntPtr][long]$r.hwnd
    switch ($r.do) {
      "probe" {
        $answer.hits = @($r.points | ForEach-Object { , @([Desk]::Hit($h, [int]$_[0], [int]$_[1]), [int][Desk]::Over($h, [int]$_[0], [int]$_[1])) })
      }
      "click" {
        $x = [int]$r.at[0]; $y = [int]$r.at[1]
        if (-not [Desk]::Over($h, $x, $y)) { $answer = @{ ok = $false; why = "Another window is over that point." } }
        else {
          $was = [Desk]::Cursor()
          $times = 1; if ($r.times) { $times = [int]$r.times }
          [Desk]::Click($x, $y, $times)
          Start-Sleep -Milliseconds 120
          [Desk]::Restore($was[0], $was[1])
          $answer.front = [Desk]::Front($h)
        }
      }
      "drag" {
        $x = [int]$r.at[0]; $y = [int]$r.at[1]
        if (-not [Desk]::Over($h, $x, $y)) { $answer = @{ ok = $false; why = "Another window is over that point." } }
        else {
          $was = [Desk]::Cursor()
          [Desk]::Drag($x, $y, [int]$r.to[0], [int]$r.to[1])
          Start-Sleep -Milliseconds 120
          [Desk]::Restore($was[0], $was[1])
        }
      }
      "text" {
        if (-not [Desk]::Front($h)) { $answer = @{ ok = $false; why = "The window isn't the one that takes the keys now." } }
        else { [Desk]::Text([string]$r.text) }
      }
      "key" {
        if (-not [Desk]::Front($h)) { $answer = @{ ok = $false; why = "The window isn't the one that takes the keys now." } }
        else { [Desk]::Press([int]$r.vk, [bool]$r.shift, [bool]$r.ctrl) }
      }
      "free" { $answer.idle = [Desk]::Idle(); $answer.shown = [Desk]::Shown($h) }
      "front" { $answer.front = [Desk]::Front($h) }
      "rect" { $answer.rect = [Desk]::Rect($h) }
      "shot" { [Desk]::Shot($h, [string]$r.file) }
      default { $answer = @{ ok = $false; why = "Unknown request." } }
    }
  } catch {
    $answer = @{ ok = $false; why = $_.Exception.Message }
  }
  [Console]::Out.WriteLine(($answer | ConvertTo-Json -Compress -Depth 6))
}
