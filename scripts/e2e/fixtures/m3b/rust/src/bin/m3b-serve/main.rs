//! Answers GET / on 127.0.0.1:8768 with the marker constant (M5-A hot reload, queue-rust.json).
//! The m3b-watch task restarts it when a .rs file changes. Standard library only: no new dependency.

use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::Duration;

mod marker;

fn main() -> std::io::Result<()> {
    let listener = TcpListener::bind("127.0.0.1:8768")?;
    for stream in listener.incoming() {
        let Ok(mut stream) = stream else { continue };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        // Read the request head before answering, so closing does not reset the connection over unread bytes.
        let mut request = Vec::new();
        let mut chunk = [0u8; 1024];
        while !request.windows(4).any(|w| w == b"\r\n\r\n") && request.len() < 8192 {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => request.extend_from_slice(&chunk[..n]),
            }
        }
        let body = format!("{}\n", marker::MARKER);
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
    }
    Ok(())
}
