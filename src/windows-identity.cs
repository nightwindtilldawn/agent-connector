// Passive Win64 inspection. Read the signer selected by Windows for the
// verified signature, not the first certificate embedded in the file.
using System;
using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

static class Identity {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct FileInfoData {
        public int size;
        public string path;
        public IntPtr handle, subject;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct TrustData {
        public int size;
        public IntPtr policy, sip;
        public int ui, revocation, choice;
        public IntPtr file;
        public int action;
        public IntPtr state, url;
        public int flags, context;
        public IntPtr settings;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Signer {
        public int size;
        public System.Runtime.InteropServices.ComTypes.FILETIME time;
        public int count;
        public IntPtr chain;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProviderCert { public int size; public IntPtr cert; }

    [DllImport("wintrust.dll", ExactSpelling=true)]
    static extern int WinVerifyTrust(IntPtr window, ref Guid id, ref TrustData data);
    [DllImport("wintrust.dll", ExactSpelling=true)]
    static extern IntPtr WTHelperProvDataFromStateData(IntPtr state);
    [DllImport("wintrust.dll", ExactSpelling=true)]
    static extern IntPtr WTHelperGetProvSignerFromChain(IntPtr provider, int i, bool counter, int j);
    static T Read<T>(IntPtr p) {
        if (p == IntPtr.Zero) throw new InvalidDataException();
        return (T)Marshal.PtrToStructure(p, typeof(T));
    }
    static string Publisher(string file, FileStream stream) {
        var info = new FileInfoData { size=Marshal.SizeOf(typeof(FileInfoData)), path=file, handle=stream.SafeFileHandle.DangerousGetHandle() };
        var guid = new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
        // WTD_UI_NONE, WTD_CHOICE_FILE, WTD_STATEACTION_VERIFY,
        // WTD_CACHE_ONLY_URL_RETRIEVAL. No online certificate fetches.
        var data = new TrustData { size=Marshal.SizeOf(typeof(TrustData)), ui=2, choice=1, action=1,
            file=Marshal.AllocHGlobal(info.size), flags=0x1000 };
        Marshal.StructureToPtr(info, data.file, false);
        try {
            if (WinVerifyTrust(new IntPtr(-1), ref guid, ref data) != 0) throw new InvalidDataException();
            var provider = WTHelperProvDataFromStateData(data.state);
            if (provider == IntPtr.Zero) throw new InvalidDataException();
            var signer = Read<Signer>(WTHelperGetProvSignerFromChain(provider, 0, false, 0));
            if (signer.count < 1) throw new InvalidDataException();
            var cert = new X509Certificate2(Read<ProviderCert>(signer.chain).cert);
            return cert.GetNameInfo(X509NameType.SimpleName, false);
        } finally {
            data.action=2;
            WinVerifyTrust(new IntPtr(-1), ref guid, ref data);
            Marshal.DestroyStructure(data.file, typeof(FileInfoData));
            Marshal.FreeHGlobal(data.file);
        }
    }

    static int Main(string[] args) {
        try {
            using (var file = File.Open(args[0], FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var hash = SHA256.Create()) {
                var digest = BitConverter.ToString(hash.ComputeHash(file)).Replace("-", "").ToLowerInvariant();
                file.Position = 0;
                var publisher = Publisher(args[0], file);
                var v = FileVersionInfo.GetVersionInfo(args[0]);
                foreach (var value in new string[] {publisher, v.ProductName, v.FileVersion})
                    if (value != null && value.IndexOfAny(new char[]{'\n','\r','\0'}) >= 0) return 74;
                Console.WriteLine(digest);
                Console.WriteLine(publisher);
                Console.WriteLine(v.ProductName);
                Console.WriteLine(v.FileVersion);
                Console.Out.Flush();
                if (args.Length == 2 && args[1] == "hold") Console.ReadLine();
                return 0;
            }
        } catch { return 74; }
    }
}
