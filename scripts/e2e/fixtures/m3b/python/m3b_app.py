"""Answers GET / on 127.0.0.1:8766 with the marker constant (M5-A hot reload, queue-python.json).

The m3b-watch task restarts it when a .py file changes.
"""

from http.server import BaseHTTPRequestHandler, HTTPServer

from m3b_marker import MARKER


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        body = f"{MARKER}\n".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        pass


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 8766), Handler).serve_forever()
