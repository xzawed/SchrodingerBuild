import signal
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import six

CANARY = (Path(__file__).resolve().parent / "canary.txt").read_text(encoding="utf-8").strip()
BODY = six.ensure_binary("python:" + CANARY)


class Handler(BaseHTTPRequestHandler):
    # BaseHTTPRequestHandler writes one stderr line per request.
    def log_message(self, format, *args):
        pass

    def do_GET(self):
        if self.path.split("?", 1)[0] != "/":
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(BODY)))
        self.end_headers()
        try:
            self.wfile.write(BODY)
        except (BrokenPipeError, ConnectionResetError):
            return


def main():
    server = HTTPServer(("0.0.0.0", 8083), Handler)

    def stop(_signum, _frame):
        # shutdown waits until serve_forever returns, so it cannot run on this thread.
        threading.Thread(target=server.shutdown).start()

    signal.signal(signal.SIGTERM, stop)
    server.serve_forever()
    server.server_close()


if __name__ == "__main__":
    main()
