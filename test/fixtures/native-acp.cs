// Offline Windows ACP fixture. Compile with Framework64 csc /reference:System.Web.Extensions.dll.
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string, object>;

static class NativeAcp {
    static string Session = "fixture-session";
    const string Flags = "--no-auto-update --model grok-4.7 --max-turns 1 --permission-mode default --no-subagents --no-memory --disable-web-search agent stdio --leader-socket";
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static void Write(object frame) { Console.WriteLine(Json.Serialize(frame)); }
    static void Reply(object id, object result) { Write(new { jsonrpc = "2.0", id, result }); }
    static void Chunk(object promptId, string text, string session = null) {
        Write(new { jsonrpc = "2.0", method = "session/update", @params = new {
            sessionId = session ?? Session, _meta = new { promptId },
            update = new { sessionUpdate = "agent_message_chunk", content = new { type = "text", text } }
        }});
    }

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
            // Exercise the production installed argv, including the empty
            // --tools value. This executable never authenticates externally.
            bool trial = args.Length == 16 && args[0] == "--tools" && args[1] == "";
            if (trial) {
                Session = "12345678-1234-4234-8234-123456789abc";
                var rest = new string[14];
                Array.Copy(args, 2, rest, 0, 14);
                args = rest;
            }
            if (args.Length != 14 || string.Join(" ", args, 0, 13) != Flags ||
                Path.GetDirectoryName(args[13]) != temp || File.Exists(args[13])) return 1;
            // libuv also supplies Windows identity and system drive variables when missing.
            const string allowed = "SystemRoot|WINDIR|PATH|HOME|USERPROFILE|GROK_HOME|APPDATA|LOCALAPPDATA|TEMP|TMP|" +
                "XDG_CONFIG_HOME|XDG_DATA_HOME|GROK_DISABLE_AUTOUPDATER|GROK_TURN_TRANSIENT_RETRY|GROK_TURN_SUMMARY|LOGONSERVER|USERDOMAIN|HOMEPATH|HOMEDRIVE|SYSTEMDRIVE|USERNAME";
            foreach (string name in Environment.GetEnvironmentVariables().Keys)
                if (!Regex.IsMatch(name, "^(" + allowed + ")$", RegexOptions.IgnoreCase)) return 2;
            // One Connector prompt must not become repeated or follow-up model requests.
            if (Environment.GetEnvironmentVariable("GROK_TURN_TRANSIENT_RETRY") != "0" ||
                Environment.GetEnvironmentVariable("GROK_TURN_SUMMARY") != "0") return 14;
            var marker = Path.Combine(Environment.GetEnvironmentVariable("GROK_HOME"), "synthetic-login");
            if (!Regex.IsMatch(File.ReadAllText(marker), @"\Afixture-[a-f0-9]{32}\z")) return 3;
            object waiting = null;
            bool authenticated = false;
            string mode = trial ? File.ReadAllText(marker + ".mode") : "";
            string line;
            while ((line = Console.ReadLine()) != null) {
                var frame = (Map)Json.DeserializeObject(line);
                var p = (Map)frame["params"];
                var method = (string)frame["method"];
                if (trial) File.AppendAllText(marker + ".events", method + "\n");
                if (waiting != null) {
                    if (method != "session/cancel" || (string)p["sessionId"] != Session) return 4;
                    Reply(waiting, new { stopReason = "cancelled" });
                    waiting = null;
                    continue;
                }
                var id = frame["id"];
                if (method == "initialize" && trial) {
                    var methods = mode == "no-cache" ? new[] {new {id="xai.api_key"}} :
                        new[] {new {id="xai.api_key"},new {id="cached_token"}};
                    Reply(id,new {protocolVersion=1, authMethods=methods});
                }
                else if (method == "initialize") Reply(id, new { protocolVersion = 1 });
                else if (trial && method=="authenticate") {
                    if (authenticated || p.Count!=2 || (string)p["methodId"]!="cached_token" ||
                        ((Map)p["_meta"]).Count!=1 || !(bool)((Map)p["_meta"])["headless"]) return 11;
                    if (mode=="reject") {Write(new {jsonrpc="2.0",id,error=new {code=-32000,message="denied"}});continue;}
                    authenticated=true;
                    if (mode=="fields") Reply(id,new {unexpected=true});
                    else if (mode=="newline") Reply(id,null);
                    else Reply(id,new {});
                }
                else if (method == "session/new") {
                    if ((string)p["cwd"] != Environment.CurrentDirectory || ((object[])p["mcpServers"]).Length != 0) return 5;
                    if (trial && !authenticated) return 12;
                    if (mode=="text" || mode=="conflict") {
                        var detail = new {sessionId=Session, cwd=Environment.CurrentDirectory, currentModelId="grok-4.7"};
                        var meta = new Map {{"x.ai/sessionDetail",detail}};
                        if (mode=="conflict") Reply(id,new {sessionId=Session,_meta=meta,models=new {currentModelId="unexpected"}});
                        else Reply(id,new {sessionId=Session,_meta=meta});
                        continue;
                    }
                    Reply(id, new { sessionId = Session, cwd = Environment.CurrentDirectory, models = new { currentModelId = "grok-4.7" } });
                } else if (method == "session/prompt" && (string)p["sessionId"] == Session) {
                    var promptId = ((Map)p["_meta"])["promptId"];
                    var part = (Map)((object[])p["prompt"])[0];
                    switch ((string)part["text"]) {
                        case "Return only AC_GROK_OK_01. Do not use tools.":
                            if (!trial || !authenticated) return 13;
                            if (mode=="empty") break;
                            if (mode=="ambiguous") Chunk("unrelated","other");
                            if (mode=="foreign") Chunk(promptId,"other","22345678-1234-4234-8234-123456789abc");
                            Chunk(promptId,"AC_GROK_");
                            if (mode=="pause") {waiting=id;continue;}
                            Chunk(promptId,"OK_01");
                            if (mode=="newline") Chunk(promptId," \t\r\n");
                            if (mode=="suffix") Chunk(promptId,"\u00a0");
                            if (mode=="clipped") Chunk(promptId,new String(' ',32000)+"other");
                            break;
                        case "ping": Chunk(promptId, "first "); Chunk(promptId, "second"); break;
                        case "pause": waiting = id; Chunk(promptId, "waiting"); continue;
                        case "crash": return 6;
                        case "child":
                            var start = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "hold") {
                                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true
                            };
                            using (var child = Process.Start(start)) {
                                if (child.StandardOutput.ReadLine() != "locked") return 7;
                                Chunk(promptId, child.Id.ToString());
                            }
                            break;
                        default: return 8;
                    }
                    Reply(id, new { stopReason = "end_turn" });
                } else return 9;
            }
            return 0;
        } catch { return 10; } // Never print profile or protocol details.
    }
}
