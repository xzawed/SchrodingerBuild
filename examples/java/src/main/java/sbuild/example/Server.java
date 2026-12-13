package sbuild.example;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;

/** GET / answers java:<marker>; the marker is canary.txt, which the build packs into the jar. */
public final class Server {
  private Server() {}

  public static void main(String[] args) throws IOException {
    byte[] body = ("java:" + marker()).getBytes(StandardCharsets.UTF_8);
    HttpServer server = HttpServer.create(new InetSocketAddress("0.0.0.0", 8086), 0);
    server.createContext("/", exchange -> answer(exchange, body));
    server.start();
    // SIGTERM: the JVM's default handling stops it.
  }

  private static void answer(HttpExchange exchange, byte[] body) throws IOException {
    try {
      if ("GET".equals(exchange.getRequestMethod()) && "/".equals(exchange.getRequestURI().toString())) {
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

  private static String marker() throws IOException {
    try (InputStream in = Server.class.getResourceAsStream("/canary.txt")) {
      if (in == null) throw new IOException("canary.txt is not in the jar");
      return new String(in.readAllBytes(), StandardCharsets.UTF_8).trim();
    }
  }
}
