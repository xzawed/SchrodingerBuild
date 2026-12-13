package m3b.serve;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

/**
 * M5-A hot reload: GET / answers the marker. The m3b-watch task compiles this file with Marker.java and restarts it
 * when a source file changes, so the constant inlined here follows the marker file.
 */
public final class Serve {
  private Serve() {}

  public static void main(String[] args) throws IOException {
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 8771), 0);
    server.createContext("/", Serve::answer);
    server.start();
    // SIGTERM: the JVM's default handling stops it.
  }

  private static void answer(HttpExchange exchange) throws IOException {
    try {
      if ("GET".equals(exchange.getRequestMethod()) && "/".equals(exchange.getRequestURI().toString())) {
        byte[] body = (Marker.MARKER + "\n").getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "text/plain");
        exchange.sendResponseHeaders(200, body.length);
        try (OutputStream out = exchange.getResponseBody()) {
          out.write(body);
        }
      } else {
        exchange.sendResponseHeaders(404, -1);
      }
    } finally {
      exchange.close();
    }
  }
}
