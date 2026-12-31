# WM_NCHITTEST and local mouse messages only to the private Electron process.
# No global cursor, desktop capture, input injection or inspection of other apps.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public class Probe {
  [StructLayout(LayoutKind.Sequential)] struct Point { public int x,y; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int l,t,r,b; }
  [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr h, int id, StringBuilder text, int bytes, out int size);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, int flags);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr w, ref Point p);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr w, ref Point p);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr w, out Rect r);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w, out Rect r);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr w, int index);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr w, uint msg, IntPtr a, IntPtr b, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

  static void Private(uint tid) {
    var title = new StringBuilder(128); int size;
    if(!GetUserObjectInformation(GetThreadDesktop(tid),2,title,256,out size)
      || title.ToString()!=Environment.GetEnvironmentVariable("TRAY_DESKTOP"))
      throw new Exception("Outside private desktop");
  }
  static void Owned(IntPtr w) {
    uint pid;
    var tid = GetWindowThreadProcessId(w,out pid);
    if(tid==0 || pid!=uint.Parse(Environment.GetEnvironmentVariable("TRAY_PID"))) throw new Exception("Foreign window");
    Private(tid);
  }
  public static void Check(IntPtr w) {
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    Private(GetCurrentThreadId());
    Owned(w);
  }
  static int Send(IntPtr w, uint msg, int button, Point p) {
    Owned(w);
    IntPtr result;
    if(SendMessageTimeout(w,msg,new IntPtr(button),new IntPtr((p.y<<16)|(p.x&65535)),2,1500,out result)==IntPtr.Zero)
      throw new Exception("Window timed out.");
    return (int)result.ToInt64();
  }
  public static bool Activated(IntPtr w) { return w==GetForegroundWindow(); }
  public static bool NoActivate(IntPtr w) { return (GetWindowLong(w,-20)&0x08000000)!=0; }
  public static int[] Box(IntPtr w) {
    Rect r, c;
    var p = new Point();
    if (!GetWindowRect(w,out r) || !GetClientRect(w,out c) || !ClientToScreen(w,ref p)) throw new Exception("No window bounds");
    return new int[] { r.l,r.t,r.r-r.l,r.b-r.t,p.x,p.y,c.r,c.b };
  }
  static IntPtr pressed;
  public static int[] At(IntPtr w,int x,int y,int width,string kind) {
    Rect r;
    if(!GetClientRect(w,out r) || width<=0) throw new Exception("No client area");
    var p=new Point { x=(int)Math.Round((double)x*r.r/width), y=(int)Math.Round((double)y*r.r/width) };
    if(!ClientToScreen(w,ref p)) throw new Exception("Cannot locate test window");
    int hit=Send(w,0x84,0,p);
    IntPtr target=WindowFromPoint(p);
    bool over=GetAncestor(target,2)==w;
    if(kind=="down" || kind=="move" || kind=="up") {
      if(kind=="down") {
        if(hit!=1 || !over || pressed!=IntPtr.Zero) throw new Exception("Not an uncovered client point");
        pressed=target;
      }
      if(GetAncestor(pressed,2)!=w || !ScreenToClient(pressed,ref p)) throw new Exception("Pointer left fixture");
      if(kind=="down") {
        Send(pressed,0x200,0,p);
        Send(pressed,0x201,1,p);
      } else if(kind=="move") Send(pressed,0x200,1,p);
      else { Send(pressed,0x202,0,p); pressed=IntPtr.Zero; }
    }
    return new int[] {hit, over?1:0};
  }
}
'@
[Console]::Out.WriteLine('{"ready":true}')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $r = $line | ConvertFrom-Json
    $h = [IntPtr][long]$r.hwnd
    [Probe]::Check($h)
    $hits = @($r.points | ForEach-Object { , [Probe]::At($h,$_[0],$_[1],$r.width,$r.kind) })
    $answer = @{hits=$hits; foreground=[Probe]::Activated($h); noActivate=[Probe]::NoActivate($h); bounds=[Probe]::Box($h)}
  } catch { $answer = @{error=$_.Exception.Message} }
  [Console]::Out.WriteLine(($answer | ConvertTo-Json -Depth 5 -Compress))
}
