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

    // Talk to the production MCP stdio relay from the job descendant so the
    // engine must corroborate both the launch nonce and socket ancestry.
    static bool ReplyToPeer(Map server, object input, string name) {
        var args = (object[])server["args"];
        if (args.Length != 5 || (string)args[1] != "--client" || (string)args[2] != "grok-acp" ||
            (string)args[3] != "--session-env" || (string)args[4] != "AGENT_CONNECTOR_GROK_LAUNCH" ||
            !((string)args[0]).EndsWith(@"\src\relay\relay.ts") || (string)server["name"]!="agent_connector") return false;
        var start = new ProcessStartInfo((string)server["command"], "\""+args[0]+"\" --client grok-acp --session-env AGENT_CONNECTOR_GROK_LAUNCH") {
            UseShellExecute=false, CreateNoWindow=true, RedirectStandardInput=true, RedirectStandardOutput=true
        };
        foreach(Map pair in (object[])server["env"]) start.EnvironmentVariables[(string)pair["name"]]=(string)pair["value"];
        if (!File.Exists(Path.Combine(start.EnvironmentVariables["AGENT_CONNECTOR_DATA"],"agent-key"))) return false;
        using(var child=Process.Start(start)) {
            child.StandardInput.WriteLine(Json.Serialize(new {jsonrpc="2.0",id=1,method="initialize",@params=new {
                protocolVersion="2024-11-05",capabilities=new {},clientInfo=new {name="fixture",version="1"}
            }}));
            if(!((Map)Json.DeserializeObject(child.StandardOutput.ReadLine())).ContainsKey("result"))return false;
            child.StandardInput.WriteLine(Json.Serialize(new {jsonrpc="2.0",method="notifications/initialized"}));
            child.StandardInput.WriteLine(Json.Serialize(new {jsonrpc="2.0",id=2,method="tools/call",@params=new {name,arguments=input}}));
            var result=(Map)((Map)Json.DeserializeObject(child.StandardOutput.ReadLine()))["result"];
            child.StandardInput.Close();
            return !result.ContainsKey("isError") || !(bool)result["isError"];
        }
    }
    static void Progress(object prompt, string status) {
        var update=new Map {{"sessionUpdate","tool_call_update"},{"toolCallId","call1"}};
        if (status!=null) update["status"]=status;
        Write(new {jsonrpc="2.0",method="session/update",@params=new {sessionId=Session,_meta=new {promptId=prompt},update}});
    }
    // Frames recorded from Unified 2.0.15 against a scripted local model.
    static void Update(object prompt, object update) {
        Write(new {jsonrpc="2.0",method="session/update",@params=new {sessionId=Session,_meta=new {promptId=prompt},update}});
    }
    static Map PeerTool(string name) {
        return new Map {{"x.ai/tool",new {version=1,name,kind=name,@namespace="grok_build",label="Use Tool",read_only=false}},{"x.ai/requestingSessionId",Session}};
    }
    static void Catalog(object prompt) {
        Update(prompt,new {sessionUpdate="tool_call",toolCallId="find1",title="search_tool",rawInput=new {query="*"},_meta=PeerTool("search_tool")});
        Update(prompt,new {sessionUpdate="tool_call_update",toolCallId="find1",kind="other",title="Search tools *",rawInput=new {variant="SearchTool",query="*"},_meta=PeerTool("search_tool")});
        Update(prompt,new {sessionUpdate="tool_call_update",toolCallId="find1",kind="other",status="completed",title="Search tools *",
            rawInput=new {variant="SearchTool",query="*"},rawOutput=new {type="SearchTool",result_count=1,content="{}"},_meta=PeerTool("search_tool")});
    }
    static void PeerStatus(object prompt, string title, object raw, string status, bool ran) {
        var update=new Map {{"sessionUpdate","tool_call_update"},{"toolCallId","call1"},{"kind","other"},{"status",status},{"title",title},{"rawInput",raw}};
        if (ran) {
            update["rawOutput"]=new {type="MCP",tool_name=title.Substring("agent_connector__".Length),server_name="agent_connector",output=new {OkayOutput="queued"}};
            update["_meta"]=PeerTool("use_tool");
        } else update["_meta"]=new {toolNotRun="cancelled"};
        Update(prompt,update);
    }
    static bool AskPeer(object prompt, string title, object raw, object shown) {
        Update(prompt,new {sessionUpdate="tool_call",toolCallId="call1",title="use_tool",rawInput=raw,_meta=PeerTool("use_tool")});
        Update(prompt,new {sessionUpdate="tool_call_update",toolCallId="call1",kind="other",title,locations=new object[0],rawInput=shown,_meta=PeerTool("use_tool")});
        Write(new {jsonrpc="2.0",method="session/request_permission",id="permission",@params=new {sessionId=Session,
            toolCall=new {toolCallId="call1",kind="other",title,rawInput=shown,_meta=PeerTool("use_tool")},
            options=new[] {new {kind="allow_always",optionId="always-allow"},new {kind="allow_once",optionId="allow-once"},new {kind="reject_once",optionId="reject-once"}}}});
        var outcome=(Map)((Map)((Map)Json.DeserializeObject(Console.ReadLine()))["result"])["outcome"];
        return (string)outcome["outcome"]=="selected" && (string)outcome["optionId"]=="allow-once";
    }
    static Map EditTool() {
        return new Map {{"x.ai/tool",new {version=1,name="search_replace",kind="edit",@namespace="grok_build",label="Edit",read_only=false}}};
    }
    static void AnnounceEdit(object prompt, string path, string before, string after, string shown=null, bool all=false) {
        var given=new Map {{"file_path",path},{"old_string",before},{"new_string",after}};
        if (all) given["replace_all"]=true;
        Update(prompt,new {sessionUpdate="tool_call",toolCallId="call1",title="search_replace",rawInput=given,_meta=EditTool()});
        var content=new[] {new {type="diff",path,oldText=before,newText=shown??after}};
        Update(prompt,new {sessionUpdate="tool_call_update",toolCallId="call1",kind="edit",title="Edit `"+path+"`",content,
            locations=new[] {new {path}},rawInput=EditInput(path,before,after,all),_meta=EditTool()});
        // The recorded client leaves the prompt ID off this last preview.
        Write(new {jsonrpc="2.0",method="session/update",@params=new {sessionId=Session,
            update=new {sessionUpdate="tool_call_update",toolCallId="call1",content}}});
    }
    static object EditInput(string path, string before, string after, bool all) {
        return new {variant="SearchReplace",file_path=path,old_string=before,new_string=after,replace_all=all};
    }
    static void RequestEdit(object prompt, string path, string before, string after, bool all=false) {
        AnnounceEdit(prompt,path,before,after,null,all);
        Write(new {jsonrpc="2.0",method="session/request_permission",id="permission",@params=new {sessionId=Session,
            toolCall=new {toolCallId="call1",kind="edit",title="Edit `"+path+"`",rawInput=EditInput(path,before,after,all),_meta=EditTool()},
            options=new[] {new {kind="allow_always",optionId="allow-edits-session"},new {kind="allow_once",optionId="allow-once"},
                new {kind="reject_once",optionId="reject-once"}}}});
    }
    static bool PermitEdit(object prompt, string path, string before, string after) {
        RequestEdit(prompt,path,before,after);
        var response=(Map)Json.DeserializeObject(Console.ReadLine());
        var outcome=(Map)((Map)response["result"])["outcome"];
        if ((string)outcome["outcome"]=="selected") return (string)outcome["optionId"]=="allow-once";
        Update(prompt,new {sessionUpdate="tool_call_update",toolCallId="call1",status="failed",_meta=new {toolNotRun="cancelled"}});
        return false;
    }
    static Map ReadTool(string path) {
        var tool=new Map {{"version",1},{"name","read_file"},{"kind","read"},{"namespace","grok_build"},{"label","Read"},{"read_only",true}};
        if (path!=null) tool["input"]=new {path};
        return new Map {{"x.ai/tool",tool},{"x.ai/requestingSessionId",Session}};
    }
    // mode: ask, unasked, ignore-refusal, other-path, foreign or twice.
    static bool Read(object prompt, string mode, string path) {
        Update(prompt,new {sessionUpdate="tool_call",toolCallId="read1",title="read_file",rawInput=new {target_file=path},_meta=ReadTool(null)});
        string title="Read `"+path+"`";
        Update(prompt,new {sessionUpdate="tool_call_update",toolCallId="read1",kind="read",title,locations=new[] {new {path}},
            rawInput=new {variant="ReadFile",target_file=path},_meta=ReadTool(path)});
        bool allowed=mode=="unasked";
        if (!allowed) {
            string asked=mode=="other-path"?"other.txt":path;
            var meta=ReadTool(asked);
            if (mode=="foreign") meta["x.ai/requestingSessionId"]="22345678-1234-4234-8234-123456789abc";
            Write(new {jsonrpc="2.0",method="session/request_permission",id="read",@params=new {sessionId=Session,
                toolCall=new {toolCallId="read1",kind="read",title="Read `"+asked+"`",rawInput=new {variant="ReadFile",target_file=asked},_meta=meta},
                options=new[] {new {kind="allow_always",optionId="always-allow"},new {kind="allow_once",optionId="allow-once"},
                    new {kind="reject_once",optionId="reject-once"}}}});
            var outcome=(Map)((Map)((Map)Json.DeserializeObject(Console.ReadLine()))["result"])["outcome"];
            allowed=(string)outcome["outcome"]=="selected";
            if (allowed && (string)outcome["optionId"]!="allow-once") throw new Exception("standing grant");
            if (mode=="ignore-refusal") allowed=true;
        }
        var update=new Map {{"sessionUpdate","tool_call_update"},{"toolCallId","read1"},{"kind","read"},{"title",title},
            {"rawInput",new {target_file=path}},{"_meta",ReadTool(null)}};
        string full=Path.Combine(Environment.CurrentDirectory,path);
        if (allowed && (File.Exists(full) || mode!="ask")) {
            string text=mode=="ask"?File.ReadAllText(full):"synthetic";
            update["status"]="completed";
            update["content"]=new[] {new {type="content",content=new {type="text",text}}};
            update["rawOutput"]=new {type="ReadFile",FileContent=new {content=text,content_concise=text,absolute_path=full,raw_output=text}};
        } else update["status"]="failed";
        Update(prompt,update);
        if (mode=="twice") Update(prompt,update);
        return allowed;
    }
    static void Todo(object prompt, string shown) {
        var todos=new[] {new {id="1",content="Read the file",status="in_progress"}};
        var meta=new Map {{"x.ai/tool",new {version=1,name="todo_write",kind="plan",@namespace="grok_build",label="Plan",read_only=false}}};
        Update(prompt,new {sessionUpdate="tool_call",toolCallId="todo1",title="todo_write",rawInput=new {merge=false,todos},_meta=meta});
        Update(prompt,new {sessionUpdate="tool_call_update",toolCallId="todo1",kind="think",title=shown,rawInput=new {variant="TodoWrite",merge=false,todos},_meta=meta});
        Update(prompt,new {sessionUpdate="tool_call_update",toolCallId="todo1",status="completed",title=shown,rawInput=new {merge=false,todos},_meta=meta});
        Update(prompt,new {sessionUpdate="plan",entries=new[] {new {content="Read the file",priority="medium",status="in_progress"}}});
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
            bool trial = args.Length == 16 && args[0] == "--tools";
            string tools=trial?args[1]:"";
            if (trial) {
                Session = "12345678-1234-4234-8234-123456789abc";
                var rest = new string[14];
                Array.Copy(args, 2, rest, 0, 14);
                args = rest;
            }
            if (args.Length != 14 ||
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
            bool peers=mode=="collaboration", coding=mode=="coding";
            if (tools!=(coding?"Edit":"") || string.Join(" ",args,0,13)!=(peers||coding?Flags.Replace("--max-turns 1","--max-turns 3"):Flags)) return 15;
            Map relay=null;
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
                    Reply(id,new {protocolVersion=1, authMethods=methods,agentCapabilities=new {loadSession=mode=="external"||peers}});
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
                else if (method=="session/list" && (mode=="external"||peers) && authenticated) {
                    for(int i=0;i<1000 && File.Exists(marker+".hold") && !File.Exists(marker+".hold.done");i++) Thread.Sleep(10);
                    Reply(id,new {sessions=new[]{new {sessionId=Session,cwd=Environment.CurrentDirectory}}});
                }
                else if (method=="session/load" && (mode=="external"||peers) && authenticated) {
                    if ((string)p["sessionId"]!=Session || (string)p["cwd"]!=Environment.CurrentDirectory || ((object[])p["mcpServers"]).Length!=(peers?1:0)) return 5;
                    if(peers)relay=(Map)((object[])p["mcpServers"])[0];
                    Update(null,new {sessionUpdate="user_message_chunk",content=new {type="text",text="previous"}});
                    Chunk(null,"answer");
                    var detail = new {sessionId=Session,cwd=Environment.CurrentDirectory,currentModelId="grok-4.7"};
                    Reply(id,new {_meta=new Map {{"sessionId",Session},{"x.ai/sessionDetail",detail},{"x.ai/resumeQuality",new {replay_disposition="full"}}}});
                }
                else if (method == "session/new") {
                    var servers=(object[])p["mcpServers"];
                    if ((string)p["cwd"] != Environment.CurrentDirectory || servers.Length != (peers?1:0)) return 5;
                    if (peers) relay=(Map)servers[0];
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
                    if (peers) {
                        var match=Regex.Match((string)part["text"],@"m-[0-9a-f]{12}");
                        if(!match.Success) return 16;
                        Write(new {jsonrpc="2.0",method="_x.ai/queue/changed",@params=new {sessionId=Session,runningKind="prompt",runningPromptId=promptId}});
                        var input=new {reply_to=match.Value,text="synthetic reply"};
                        string tool="agent_connector__send_message";
                        string scenario=Regex.Match((string)part["text"],"fixture:([a-z-]+)").Groups[1].Value;
                        object raw=new {tool_name=tool,tool_input=input};
                        // The real client reorders the fields between messages.
                        object shown=new {tool_input=new {text=input.text,reply_to=input.reply_to},variant="MCPTool",tool_name=tool};
                        if(scenario=="list-tasks"){
                            tool="agent_connector__list_tasks";
                            raw=new {tool_name=tool,tool_input=new {}};
                            shown=new {tool_input=new {},variant="MCPTool",tool_name=tool};
                        }
                        Catalog(promptId);
                        // Synthetic resource attempts, distinct from ordinary tool lookup.
                        if (scenario=="list-resources" || scenario=="read-resource") {
                            bool fetchResource=scenario=="read-resource";
                            string resourceTool=fetchResource ? "FetchMcpResource" : "ListMcpResources";
                            object resource=fetchResource ? (object)new {server="agent_connector",uri="fixture://note"} : new {};
                            Update(promptId,new {sessionUpdate="tool_call",toolCallId="resource1",title=resourceTool,_meta=PeerTool(resourceTool),rawInput=resource});
                            Chunk(promptId,"replied");
                            Reply(id,new {stopReason="end_turn"});
                            continue;
                        }
                        if (scenario=="other-tool") {
                            Update(promptId,new {sessionUpdate="tool_call",toolCallId="call1",title="use_tool",_meta=PeerTool("use_tool"),
                                rawInput=new {tool_name="agent_connector__mcp_auth",tool_input=new {}}});
                            Chunk(promptId,"replied");
                            Reply(id,new {stopReason="end_turn"});
                            continue;
                        }
                        if (scenario=="unasked") {
                            Update(promptId,new {sessionUpdate="tool_call",toolCallId="call1",title="use_tool",rawInput=raw,_meta=PeerTool("use_tool")});
                            PeerStatus(promptId,tool,shown,"completed",true);
                            Chunk(promptId,"replied");
                            Reply(id,new {stopReason="end_turn"});
                            continue;
                        }
                        bool agreed=AskPeer(promptId,tool,raw,shown);
                        if (!agreed) {
                            PeerStatus(promptId,tool,shown,"failed",false);
                            Reply(id,new {stopReason="cancelled"});
                            continue;
                        }
                        if (scenario=="changed-report") {
                            PeerStatus(promptId,tool,new {variant="MCPTool",tool_name=tool,tool_input=new {reply_to=input.reply_to,text="other"}},"completed",true);
                            Chunk(promptId,"replied");
                            Reply(id,new {stopReason="end_turn"});
                            continue;
                        }
                        if (!ReplyToPeer(relay,scenario=="list-tasks"?(object)new {}:input,tool.Substring("agent_connector__".Length))) return 17;
                        PeerStatus(promptId,tool,shown,"completed",true);
                        Chunk(promptId,"replied");
                        Reply(id,new {stopReason="end_turn"});
                        continue;
                    }
                    var read=((string)part["text"]).Split('|');
                    if (coding && read[0]=="read") {
                        Chunk(promptId,"looking");
                        if (!Read(promptId,read[1],read[2])) {
                            Reply(id,new {stopReason="cancelled"});
                            continue;
                        }
                        Chunk(promptId,"read done");
                        Reply(id,new {stopReason="end_turn"});
                        continue;
                    }
                    // "early:" sends the claimed success before the contradictory report.
                    bool early=((string)part["text"]).StartsWith("early:");
                    string request=early?((string)part["text"]).Substring(6):(string)part["text"];
                    switch (request) {
                        case "todo": case "todo-changed":
                            if (!coding) return 18;
                            Todo(promptId,(string)part["text"]=="todo"?"Updating plan":"Shell");
                            Chunk(promptId,"planned");
                            break;
                        case "outside":
                            if (!coding) return 18;
                            var outside=Path.Combine(Environment.CurrentDirectory,"..","other.js");
                            PermitEdit(promptId,outside,"a","b");
                            return 19;
                        case "completed": case "in_progress": case "missing-status": case "silent": case "replaced": case "after-denial": case "pending":
                        case "other-preview": case "replace-all": case "unlabelled":
                            if (!coding) return 18;
                            string scenario=(string)part["text"];
                            string target=Path.Combine(Environment.CurrentDirectory,"sum.js");
                            if (File.ReadAllText(target)!="synthetic before") return 20;
                            if (scenario=="after-denial") {
                                if (PermitEdit(promptId,target,"synthetic before","after")) return 21;
                            } else if (scenario=="pending") RequestEdit(promptId,target,"synthetic before","after");
                            else AnnounceEdit(promptId,target,"synthetic before","after",scenario=="other-preview"?"other":null,scenario=="replace-all");
                            if (scenario=="silent" || scenario=="replaced") {
                                // A refused method provides a round trip so the host has
                                // bound the original file before we change it.
                                Write(new {jsonrpc="2.0",method="fixture/barrier",id="barrier"});
                                var barrier=(Map)Json.DeserializeObject(Console.ReadLine());
                                if ((string)barrier["id"]!="barrier" || !barrier.ContainsKey("error")) return 22;
                                if (scenario=="silent") File.WriteAllText(target,"after");
                                else {
                                    var timestamp=File.GetLastWriteTimeUtc(target);
                                    File.Move(target,target+".old");
                                    File.WriteAllText(target,"synthetic change");
                                    File.SetLastWriteTimeUtc(target,timestamp);
                                }
                            } else if (scenario=="unlabelled")
                                Write(new {jsonrpc="2.0",method="session/update",@params=new {sessionId=Session,
                                    update=new {sessionUpdate="tool_call_update",toolCallId="call1",status="completed"}}});
                            else Progress(promptId,scenario=="missing-status"?null:scenario=="in_progress"?scenario:"completed");
                            Chunk(promptId,"claimed success");
                            break;
                        case "altered-after-approval": case "unlabelled-after-approval": case "not-run-after-approval": case "other-output": case "again-after-done":
                        case "changed-after-denial": case "unexplained-after-denial": case "progress-elsewhere": case "completed-elsewhere": case "elsewhere-after-denial":
                            if (!coding) return 18;
                            string late=request, path=Path.Combine(Environment.CurrentDirectory,"sum.js");
                            const string was="synthetic before", now="synthetic after";
                            RequestEdit(promptId,path,was,now);
                            var decided=(Map)((Map)((Map)Json.DeserializeObject(Console.ReadLine()))["result"])["outcome"];
                            if (((string)decided["outcome"]=="selected")==late.EndsWith("denial")) return 23;
                            if (early) Chunk(promptId,"claimed success");
                            var report=new Map {{"sessionUpdate","tool_call_update"},{"toolCallId","call1"}};
                            var same=new[] {new {type="diff",path,oldText=was,newText=now}};
                            var other=new[] {new {type="diff",path,oldText=was,newText="other"}};
                            if (late=="altered-after-approval") {report["status"]="completed"; report["content"]=other;}
                            if (late=="unlabelled-after-approval") report["content"]=other;
                            if (late=="not-run-after-approval") {report["status"]="failed"; report["_meta"]=new {toolNotRun="cancelled"};}
                            if (late=="other-output") {
                                report["status"]="completed"; report["content"]=same;
                                report["rawOutput"]=new {type="SearchReplace",EditsApplied=new {old_string=was,new_string="other",absolute_path=path}};
                            }
                            if (late=="again-after-done") {report["status"]="completed"; Update(promptId,report);}
                            if (late=="changed-after-denial") {
                                report["status"]="failed"; report["_meta"]=new {toolNotRun="cancelled"}; report["rawInput"]=EditInput(path,was,now,true);
                            }
                            if (late=="unexplained-after-denial") report["status"]="failed";
                            if (late.Contains("elsewhere")) {
                                report["status"]=late=="progress-elsewhere"?"in_progress":late=="completed-elsewhere"?"completed":"failed";
                                report["locations"]=new[] {new {path=Path.Combine(Environment.CurrentDirectory,"other.js")}};
                                if (late.EndsWith("denial")) report["_meta"]=new {toolNotRun="cancelled"};
                            }
                            if (late=="unlabelled-after-approval") Write(new {jsonrpc="2.0",method="session/update",@params=new {sessionId=Session,update=report}});
                            else Update(promptId,report);
                            if (!early) Chunk(promptId,"claimed success");
                            break;
                        case "edit":
                            if (!coding) return 18;
                            Write(new {jsonrpc="2.0",method="session/update",@params=new {sessionId=Session,_meta=new {promptId},
                                update=new {sessionUpdate="plan",entries=new[]{new {content="Fix addition",status="in_progress"}}}}});
                            string file=Path.Combine(Environment.CurrentDirectory,"sum.js");
                            const string before="export const sum = (a,b) => a-b;", after="export const sum = (a,b) => a+b;";
                            bool permitted=PermitEdit(promptId,file,before,after);
                            if (permitted && File.ReadAllText(file)==before) {
                                Progress(promptId,"in_progress");
                                File.WriteAllText(file,after);
                                Progress(promptId,"completed");
                            }
                            if (!permitted) {
                                Reply(id,new {stopReason="cancelled"});
                                continue;
                            }
                            Chunk(promptId,"applied");
                            break;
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
