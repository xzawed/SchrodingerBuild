use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

const CANARY: &str = include_str!("canary.txt");
const SIGTERM: i32 = 15;

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_term(_: i32) {
    STOP.store(true, Ordering::Relaxed);
}

unsafe extern "C" {
    fn signal(signum: i32, handler: extern "C" fn(i32)) -> *const ();
}

fn main() {
    unsafe {
        let _ = signal(SIGTERM, on_term);
    }
    let listener = TcpListener::bind("0.0.0.0:8081").expect("bind");
    listener.set_nonblocking(true).expect("nonblocking");
    while !STOP.load(Ordering::Relaxed) {
        match listener.accept() {
            Ok((stream, _)) => handle(stream),
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(50));
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
}

fn handle(mut stream: TcpStream) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let mut buf = [0u8; 1024];
    let mut n = 0;
    while n < buf.len() && !buf[..n].contains(&b'\n') {
        match stream.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(read) => n += read,
            Err(_) => break,
        }
    }
    let body = if is_get_root(&buf[..n]) {
        format!("rust:{}", CANARY.trim())
    } else {
        let _ = stream
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
    };
    let mut len = itoa::Buffer::new();
    let resp = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        len.format(body.len())
    );
    let _ = stream.write_all(resp.as_bytes());
}

fn is_get_root(buf: &[u8]) -> bool {
    let end = buf.iter().position(|&b| b == b'\n').unwrap_or(buf.len());
    let mut line = &buf[..end];
    if line.last() == Some(&b'\r') {
        line = &line[..line.len() - 1];
    }
    let mut parts = line.split(|&b| b == b' ');
    parts.next() == Some(b"GET") && parts.next() == Some(b"/")
}

#[cfg(test)]
mod tests {
    use super::is_get_root;

    #[test]
    fn get_root_is_recognized() {
        assert!(is_get_root(b"GET / HTTP/1.1\r\nHost: x\r\n"));
        assert!(!is_get_root(b"GET /other HTTP/1.1\r\n"));
        assert!(!is_get_root(b"POST / HTTP/1.1\r\n"));
    }

    // The M12 e2e (T2) commits fail-canary.txt next to Cargo.toml; its text becomes the failure message.
    #[test]
    fn fails_with_the_fail_canary() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/fail-canary.txt");
        if let Ok(text) = std::fs::read_to_string(path) {
            panic!("{}", text.trim());
        }
    }
}
