mod graph;
mod overview;
mod protocol;
mod refs;
mod status;

use std::io::{BufRead, BufWriter, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex};

use protocol::{EngineError, Request, Response, ENGINE_VERSION};
use serde_json::{json, Value};

struct InFlightGuard(Arc<(Mutex<usize>, Condvar)>);

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.0;
        if let Ok(mut count) = lock.lock() {
            *count = count.saturating_sub(1);
            if *count == 0 {
                cvar.notify_all();
            }
        }
    }
}

fn dispatch_op(op: &str, params: &Value) -> Result<Value, EngineError> {
    match op {
        "ping" => Ok(json!({
            "version": ENGINE_VERSION,
            "engine": "gix",
            "protocol": 1
        })),
        "status" => status::handle_status(params),
        "repos_overview" => overview::handle_repos_overview(params),
        "branches_and_base" => refs::handle_branches_and_base(params),
        "commit_graph" => graph::handle_commit_graph(params),
        "last_commits" => graph::handle_last_commits(params),
        other => Err(EngineError::fallback(format!("unknown op: {other}"))),
    }
}

fn write_response(writer: &Arc<Mutex<BufWriter<std::io::Stdout>>>, response: &Response) {
    if let Ok(line) = serde_json::to_string(response) {
        if let Ok(mut guard) = writer.lock() {
            let _ = guard.write_all(line.as_bytes());
            let _ = guard.write_all(b"\n");
            let _ = guard.flush();
        }
    }
}

fn main() {
    let stdin = std::io::stdin();
    let writer = Arc::new(Mutex::new(BufWriter::new(std::io::stdout())));
    let in_flight = Arc::new((Mutex::new(0usize), Condvar::new()));

    for line_result in stdin.lock().lines() {
        let Ok(line) = line_result else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: Request = match serde_json::from_str(trimmed) {
            Ok(req) => req,
            Err(_) => continue,
        };

        if let Ok(mut count) = in_flight.0.lock() {
            *count += 1;
        }
        let guard_ref = Arc::clone(&in_flight);
        let writer_clone = Arc::clone(&writer);
        let req_id = req.id;
        let _req_v = req.v;
        rayon::spawn(move || {
            let _guard = InFlightGuard(guard_ref);
            let outcome = catch_unwind(AssertUnwindSafe(|| dispatch_op(&req.op, &req.params)));
            let response = match outcome {
                Ok(Ok(data)) => Response::ok(req_id, data),
                Ok(Err(EngineError::Fallback(reason))) => Response::fallback(req_id, reason),
                Err(_) => Response::fallback(req_id, "panic in rust read engine"),
            };
            write_response(&writer_clone, &response);
        });
    }

    let (lock, cvar) = &*in_flight;
    if let Ok(mut count) = lock.lock() {
        while *count > 0 {
            count = match cvar.wait(count) {
                Ok(guard) => guard,
                Err(_) => break,
            };
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ping_returns_gix_engine_metadata() {
        let value = dispatch_op("ping", &json!({})).expect("ping should succeed");
        assert_eq!(value.get("engine").and_then(|v| v.as_str()), Some("gix"));
        assert_eq!(value.get("protocol").and_then(|v| v.as_i64()), Some(1));
    }

    #[test]
    fn unknown_op_returns_fallback() {
        match dispatch_op("nonexistent", &json!({})) {
            Err(EngineError::Fallback(_)) => {}
            Ok(_) => panic!("expected fallback for unknown op"),
        }
    }
}
