// Offline Windows stand-in for an MSP host. Compile with Framework64 csc /reference:System.Web.Extensions.dll.
// It encodes this project's assumptions about the protocol (docs/muse.md). It is not Muse Code, signs in to
// nothing and opens no socket.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string, object>;

static class NativeMsp {
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static string Session = "";
    static int Items = 0;
    static void Write(object frame) { Console.WriteLine(Json.Serialize(frame)); }
    static void Reply(object id, object result) { Write(new { jsonrpc = "2.0", id, result }); }
    static void Notify(string method, object @params) { Write(new { jsonrpc = "2.0", method, @params }); }
    static void Say(string turnId, params string[] parts) {
        string itemId = "item-" + (++Items);
        Notify("item/started", new { sessionId = Session, turnId, item = new { itemId, kind = "agentMessage" } });
        foreach (string part in parts) Notify("item/delta", new { sessionId = Session, itemId, delta = part });
        Notify("item/completed", new { sessionId = Session, turnId, item = new { itemId, kind = "agentMessage", text = string.Concat(parts) } });
    }
    static void Finish(string turnId, string terminal) { Notify("turn/completed", new { sessionId = Session, turnId, terminal }); }

    static int Main(string[] args) {
        try {
            Console.OutputEncoding = new UTF8Encoding(false);
            Console.InputEncoding = new UTF8Encoding(false);
            string temp = Environment.GetEnvironmentVariable("TEMP");
            if (args.Length == 1 && args[0] == "hold") {
                using (File.Open(Path.Combine(temp, "child.lock"), FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    Console.WriteLine("locked");
                    Thread.Sleep(60000);
                }
                return 0;
            }
            // The production argv, exactly.
            if (args.Length != 1 || args[0] != "serve") return 1;
            // libuv also supplies Windows identity and system drive variables when missing.
            const string allowed = "SystemRoot|WINDIR|PATH|HOME|USERPROFILE|MUSE_HOME|APPDATA|LOCALAPPDATA|TEMP|TMP|" +
                "XDG_CONFIG_HOME|XDG_DATA_HOME|LOGONSERVER|USERDOMAIN|HOMEPATH|HOMEDRIVE|SYSTEMDRIVE|USERNAME";
            var names = new List<string>();
            foreach (string name in Environment.GetEnvironmentVariables().Keys) {
                if (!Regex.IsMatch(name, "^(" + allowed + ")$", RegexOptions.IgnoreCase)) return 2;
                names.Add(name.ToUpperInvariant());
            }
            names.Sort(StringComparer.Ordinal);
            string home = Environment.GetEnvironmentVariable("MUSE_HOME");
            var marker = Path.Combine(home, "synthetic-login");
            if (!Regex.IsMatch(File.ReadAllText(marker), @"\Afixture-[a-f0-9]{32}\z")) return 3;
            string mode = File.Exists(marker + ".mode") ? File.ReadAllText(marker + ".mode") : "";
            if (mode == "exit") return 5;
            string waiting = null;
            string line;
            while ((line = Console.ReadLine()) != null) {
                if (mode == "silent") continue;
                var frame = (Map)Json.DeserializeObject(line);
                var method = (string)frame["method"];
                var p = frame.ContainsKey("params") ? (Map)frame["params"] : new Map();
                if (method == "initialized") continue;
                var id = frame["id"];
                if (method == "initialize") {
                    if (mode == "garbage") { Console.WriteLine("{not json}"); continue; }
                    Reply(id, new {
                        schema = new { fingerprint = "sha256:" + new String('a', 64), version = 1 },
                        serverInfo = new { name = "msp-fixture", version = "0.0.0-fixture" },
                        museHome = mode == "other-home" ? temp : home,
                        platformOs = "windows",
                        grantedCapabilities = new object[0]
                    });
                } else if (method == "account/read") {
                    // The synthetic sign-in of test/fixtures/native-muse.ts.
                    if (mode == "signed-out") Reply(id, new { state = "loggedOut", credentialRequired = true });
                    else Reply(id, new { state = "accountLogin", label = mode == "other-account" ? "someone-else" : "offline-example", credentialRequired = true });
                } else if (method == "session/start") {
                    if ((string)p["workspaceRoot"] != Environment.CurrentDirectory || Session != "") return 4;
                    Session = (string)p["sessionId"];
                    string now = DateTime.UtcNow.ToString("o");
                    var session = new Map {
                        {"sessionId", Session}, {"workspaceRoot", Environment.CurrentDirectory}, {"modelId", p["modelId"]},
                        {"providerId", null}, {"activeTurnId", null}, {"forkedFrom", null}, {"path", ""},
                        {"status", "loaded"}, {"turnCount", 0}, {"createdAt", now}, {"updatedAt", now}
                    };
                    Notify("session/started", new { session });
                    Reply(id, new { session });
                } else if (method == "turn/cancel") {
                    if ((string)p["sessionId"] != Session || waiting == null || (string)p["turnId"] != waiting) return 7;
                    Reply(id, new { commandId = p["commandId"], status = "accepted" });
                    Finish(waiting, "cancelled");
                    waiting = null;
                } else if (method == "turn/start" && (string)p["sessionId"] == Session && waiting == null) {
                    string turnId = (string)p["commandId"];
                    var part = (Map)((object[])p["input"])[0];
                    Reply(id, new { commandId = turnId, turnId, disposition = "started" });
                    Notify("turn/started", new { sessionId = Session, turnId });
                    switch ((string)part["text"]) {
                        case "ping": Say(turnId, "first ", "second"); break;
                        case "pause": Say(turnId, "waiting"); waiting = turnId; continue;
                        case "env": Say(turnId, string.Join("|", names.ToArray())); break;
                        case "args": Say(turnId, string.Join(" ", args)); break;
                        case "cwd": Say(turnId, Environment.CurrentDirectory); break;
                        case "image": Say(turnId, Path.GetFileName(Process.GetCurrentProcess().MainModule.FileName)); break;
                        case "crash": return 6;
                        // The sign-in changes while the turn is running. The turn is left open.
                        case "account":
                            Notify("account/changed", new { state = "accountLogin", label = "offline-example", credentialRequired = true });
                            waiting = turnId;
                            continue;
                        case "child":
                            var start = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "hold") {
                                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true
                            };
                            using (var child = Process.Start(start)) {
                                if (child.StandardOutput.ReadLine() != "locked") return 8;
                                Say(turnId, child.Id.ToString());
                            }
                            break;
                        default: return 9;
                    }
                    Finish(turnId, "completed");
                } else return 10;
            }
            return 0;
        } catch { return 11; } // Never print profile or protocol details.
    }
}
