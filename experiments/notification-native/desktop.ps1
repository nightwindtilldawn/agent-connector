# A private, non-input desktop. Never attach to, inspect, capture or switch the interactive desktop.
# Only the explicitly named Electron process runs here. Its temp directories come from run.mjs.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public class DesktopExperiment {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct Startup {
    public int size; public string reserved, desktop, title;
    public int x,y,w,h,cx,cy,fill,flags;
    public short show, bytes; public IntPtr reserved2, stdin, stdout, stderr;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Child { public IntPtr process, thread; public int pid, tid; }

  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktop(string name, string device, IntPtr mode, int flags, int access, IntPtr attrs);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcess(string exe, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit,
    int flags, IntPtr env, string cwd, ref Startup startup, out Child child);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, int milliseconds);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out int code);
  [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr handle, int code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  public static int Launch(string name, string exe, string main, string cwd, string scale) {
    // READOBJECTS | CREATEWINDOW | CREATEMENU | ENUMERATE | WRITEOBJECTS. No SWITCHDESKTOP.
    IntPtr desktop = CreateDesktop(name,null,IntPtr.Zero,0,0xc7,IntPtr.Zero);
    if (desktop == IntPtr.Zero) throw new Win32Exception();
    try {
      var startup = new Startup { size=Marshal.SizeOf(typeof(Startup)), desktop=name };
      var cmd = new StringBuilder("\""+exe+"\" --force-device-scale-factor="+scale+" \""+main+"\"");
      Child child;
      if (!CreateProcess(exe,cmd,IntPtr.Zero,IntPtr.Zero,false,0x08000000,IntPtr.Zero,cwd,ref startup,out child))
        throw new Win32Exception();
      try {
        if (WaitForSingleObject(child.process,120000) != 0) {
          TerminateProcess(child.process,124);
          throw new TimeoutException("Synthetic Electron timed out.");
        }
        int code;
        if (!GetExitCodeProcess(child.process,out code)) throw new Win32Exception();
        return code;
      } finally { CloseHandle(child.thread); CloseHandle(child.process); }
    } finally { CloseDesktop(desktop); }
  }
}
'@
if ($env:TRAY_DESKTOP -notmatch '^NotificationProbe_[a-f0-9]{32}$' -or
    $env:TRAY_SCALE -notin '1','1.25','1.5','1.75','2') { throw 'Use run.mjs' }
$main = Join-Path $PSScriptRoot 'native.cjs'
exit [DesktopExperiment]::Launch($env:TRAY_DESKTOP, $env:TRAY_ELECTRON, $main, $env:TEMP, $env:TRAY_SCALE)
