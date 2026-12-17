//! barta-agent: dials out to the barta hub, sends SMS through gsmctl, forwards received SMS.
//! Usage: barta-agent pair <wss-url> <code>   then   barta-agent

use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::error::Error;
use std::fs::OpenOptions;
use std::io::{ErrorKind, Write};
use std::net::TcpStream;
use std::os::unix::fs::OpenOptionsExt;
use std::process::Command;
use std::time::{Duration, Instant};
use std::{env, fs, thread};
use tungstenite::client::IntoClientRequest;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

type Ws = WebSocket<MaybeTlsStream<TcpStream>>;
type Res<T = ()> = Result<T, Box<dyn Error>>;

const TICK: Duration = Duration::from_secs(10);
const PING_EVERY: Duration = Duration::from_secs(30);
const DEAD_AFTER: Duration = Duration::from_secs(90);

fn main() {
    let config = env::var("BARTA_CONFIG").unwrap_or_else(|_| "/etc/barta.json".into());
    let args: Vec<String> = env::args().collect();

    if args.get(1).map(String::as_str) == Some("pair") && args.len() == 4 {
        match pair(&args[2], &args[3], &config) {
            Ok(id) => println!("paired as device {id}"),
            Err(e) => {
                eprintln!("pairing failed: {e}");
                std::process::exit(1);
            }
        }
        return;
    }

    let cfg: Value = fs::read_to_string(&config)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| {
            eprintln!("not paired. run: barta-agent pair <wss-url> <code>");
            std::process::exit(1);
        });
    let (url, token) = (cfg["url"].as_str().unwrap_or_default(), cfg["token"].as_str().unwrap_or_default());

    // survives reconnects, so a resent job is not sent twice
    let mut done: VecDeque<String> = VecDeque::new();
    let mut backoff = 1;
    loop {
        let started = Instant::now();
        if let Err(e) = run(url, token, &mut done) {
            eprintln!("link down: {e}");
        }
        if started.elapsed() > Duration::from_secs(60) {
            backoff = 1;
        }
        thread::sleep(Duration::from_secs(backoff));
        backoff = (backoff * 2).min(60);
    }
}

fn connect(url: &str, header: &'static str, value: &str) -> Res<Ws> {
    let mut req = url.into_client_request()?;
    req.headers_mut().insert(header, value.parse()?);
    let host = fs::read_to_string("/proc/sys/kernel/hostname").unwrap_or_else(|_| "barta".into());
    req.headers_mut().insert("x-device-name", host.trim().parse()?);
    let (mut ws, _) = tungstenite::connect(req)?;
    // a read timeout lets one thread also poll the inbox and keep the link alive
    match ws.get_mut() {
        MaybeTlsStream::Plain(s) => s.set_read_timeout(Some(TICK))?,
        MaybeTlsStream::Rustls(s) => s.get_mut().set_read_timeout(Some(TICK))?,
        _ => {}
    }
    Ok(ws)
}

fn pair(url: &str, code: &str, config: &str) -> Res<String> {
    let mut ws = connect(url, "x-pair-code", code)?;
    loop {
        if let Message::Text(t) = ws.read()? {
            let m: Value = serde_json::from_str(&t)?;
            if m["t"] == "paired" {
                let saved = json!({ "url": url, "token": m["token"] }).to_string();
                OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(config)?.write_all(saved.as_bytes())?;
                ws.close(None).ok();
                return Ok(m["id"].as_str().unwrap_or_default().into());
            }
        }
    }
}

fn run(url: &str, token: &str, done: &mut VecDeque<String>) -> Res {
    let mut ws = connect(url, "authorization", &format!("Bearer {token}"))?;
    ws.send(Message::text(hello().to_string()))?;
    let mut forwarded: HashSet<String> = HashSet::new();
    let (mut last_rx, mut last_ping, mut last_poll) = (Instant::now(), Instant::now(), Instant::now() - TICK);

    loop {
        match ws.read() {
            Ok(Message::Text(t)) => {
                last_rx = Instant::now();
                handle(&mut ws, &t, done, &mut forwarded)?;
            }
            Ok(Message::Close(_)) => return Ok(()),
            Ok(_) => last_rx = Instant::now(),
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(e) => return Err(e.into()),
        }
        if last_rx.elapsed() > DEAD_AFTER {
            return Err("no reply from hub".into());
        }
        if last_ping.elapsed() > PING_EVERY {
            ws.send(Message::text("ping"))?;
            last_ping = Instant::now();
        }
        if last_poll.elapsed() >= TICK {
            for m in inbox() {
                if forwarded.insert(m["ref"].to_string()) {
                    ws.send(Message::text(m.to_string()))?;
                }
            }
            last_poll = Instant::now();
        }
    }
}

// firmware lets the hub flag vulnerable routers; caps tell it what else the device can do later
fn hello() -> Value {
    let fw = fs::read_to_string("/etc/version").unwrap_or_default();
    let tailscale = ["tailscale", "/usr/local/usr/sbin/tailscale"].iter().any(|b| Command::new(b).arg("version").output().is_ok());
    let caps: Vec<&str> = if tailscale { vec!["sms", "tailscale"] } else { vec!["sms"] };
    json!({ "t": "hello", "v": 1, "caps": caps, "fw": fw.trim() })
}

fn handle(ws: &mut Ws, text: &str, done: &mut VecDeque<String>, forwarded: &mut HashSet<String>) -> Res {
    let Ok(m) = serde_json::from_str::<Value>(text) else { return Ok(()) };
    match m["t"].as_str() {
        Some("send") => {
            let (id, to, body) = (m["id"].as_str().unwrap_or_default(), m["to"].as_str().unwrap_or_default(), m["text"].as_str().unwrap_or_default());
            let key = format!("{id}/{to}");
            let result = if done.contains(&key) { Ok(()) } else { send_sms(to, body) };
            if result.is_ok() && !done.contains(&key) {
                done.push_back(key);
                if done.len() > 1000 {
                    done.pop_front();
                }
            }
            let reply = match result {
                Ok(()) => json!({ "t": "sent", "id": id, "to": to }),
                Err(e) => json!({ "t": "failed", "id": id, "to": to, "error": e }),
            };
            ws.send(Message::text(reply.to_string()))?;
            // ponytail: fixed pacing per SIM; make it a setting if carriers differ
            thread::sleep(Duration::from_secs(1));
        }
        Some("ack") => {
            let r = m["ref"].as_str().unwrap_or_default();
            if r.bytes().all(|b| b.is_ascii_digit()) && !r.is_empty() {
                gsmctl(&["-S", "-d", r]).ok();
                forwarded.remove(&m["ref"].to_string());
            }
        }
        _ => {}
    }
    Ok(())
}

fn gsmctl(args: &[&str]) -> Result<String, String> {
    let bin = env::var("BARTA_GSMCTL").unwrap_or_else(|_| "gsmctl".into());
    let out = Command::new(bin).args(args).output().map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    // gsmctl reports errors on stderr and still exits 0 (seen on 7.10.2)
    let all = format!("{stdout}{}", String::from_utf8_lossy(&out.stderr));
    let lower = all.to_lowercase();
    if !out.status.success() || lower.contains("error") || lower.contains("fail") {
        return Err(all.trim().chars().take(200).collect());
    }
    Ok(stdout)
}

fn send_sms(to: &str, text: &str) -> Result<(), String> {
    let digits = to.strip_prefix('+').unwrap_or(to);
    if !(3..=15).contains(&digits.len()) || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err("bad number".into());
    }
    // argv, never a shell: the text cannot inject commands
    gsmctl(&["-S", "-s", &format!("{to} {text}")]).map(|_| ())
}

/// Parses `gsmctl -S -l all` blocks of `Index:`, `Date:`, `Sender:`, `Text:`, `Status:` lines.
fn parse_inbox(out: &str) -> Vec<Value> {
    let mut msgs: Vec<Value> = vec![];
    let mut last_key = "";
    for line in out.lines() {
        let field = line.split_once(": ").filter(|(k, _)| ["Index", "Date", "Sender", "Text", "Status"].contains(k));
        match (field, msgs.last_mut()) {
            (Some(("Index", v)), _) => {
                msgs.push(json!({ "t": "recv", "ref": v.trim(), "from": "", "text": "", "at": "" }));
                last_key = "Index";
            }
            (Some((k, v)), Some(m)) => {
                let name = match k { "Sender" => "from", "Date" => "at", "Text" => "text", _ => "status" };
                m[name] = json!(v);
                last_key = k;
            }
            // multi-line message text
            (None, Some(m)) if last_key == "Text" => m["text"] = json!(format!("{}\n{line}", m["text"].as_str().unwrap_or_default())),
            _ => {}
        }
    }
    msgs.into_iter().filter(|m| !m["from"].as_str().unwrap_or_default().is_empty()).collect()
}

fn inbox() -> Vec<Value> {
    gsmctl(&["-S", "-l", "all"]).map(|out| parse_inbox(&out)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_inbox() {
        let out = "Index: 1\nDate: 2026-11-26 10:27:20\nSender: +37061111111\nText: Hello\nsecond line\nStatus: read\n\nIndex: 4\nDate: 2026-11-27 09:00:00\nSender: +6421000000\nText: Code 1234\nStatus: unread\n";
        let m = super::parse_inbox(out);
        assert_eq!(m.len(), 2);
        assert_eq!(m[0]["ref"], "1");
        assert_eq!(m[0]["text"], "Hello\nsecond line");
        assert_eq!(m[1]["from"], "+6421000000");
        assert_eq!(m[1]["at"], "2026-11-27 09:00:00");
    }
}
