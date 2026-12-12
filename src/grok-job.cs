// Win64 lifetime witness for one managed client. The job handle is private and
// non-inheritable. The client inherits the job membership and the original ACP pipes.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

static class GrokJob {
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int size);
    [DllImport("kernel32.dll")] static extern bool QueryInformationJobObject(IntPtr job, int kind, [Out] byte[] data, int size, IntPtr length);

    static int Main(string[] args) {
        const int Drained = 73, NotStarted = 74; // src/grok-process.ts
        IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on Win64. Kill on last handle close, no breakaway.
        byte[] limits = new byte[144];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
        if (IntPtr.Size != 8 || job == IntPtr.Zero ||
            !SetInformationJobObject(job, 9, limits, limits.Length) ||
            !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) return NotStarted;

        Process client;
        try {
            // Redirect stderr so .NET explicitly passes our stdin/stdout handles even without
            // a console. Only this wrapper writes lifecycle notices on the outer stderr.
            client = Process.Start(new ProcessStartInfo(args[0], args[1]) {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true
            });
        } catch (System.ComponentModel.Win32Exception) {
            return NotStarted;
        }
        client.StandardError.BaseStream.CopyToAsync(System.IO.Stream.Null);
        client.WaitForExit();
        // ActiveProcesses in JOBOBJECT_BASIC_ACCOUNTING_INFORMATION includes this process.
        // Intermediate parents can already be gone. A failed query never proves the job drained.
        byte[] counts = new byte[48];
        while (!QueryInformationJobObject(job, 1, counts, counts.Length, IntPtr.Zero) || BitConverter.ToUInt32(counts, 40) != 1) {
            Console.Error.WriteLine("AC_GROK_DRAINING");
            Thread.Sleep(150);
        }
        return Drained;
    }
}
