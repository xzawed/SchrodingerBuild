// Answers GET / on 127.0.0.1:8770 with the marker constant (M5-A hot reload, queue-cpp.json).
// The m3b-watch task rebuilds and restarts it when a .h file changes. POSIX sockets only.
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include <cstring>
#include <string>

#include "m3b_marker.h"

int main() {
  int server = socket(AF_INET, SOCK_STREAM, 0);
  if (server < 0) return 1;
  int on = 1;
  // The watch starts the next server as soon as the last one is gone.
  setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
  sockaddr_in address{};
  address.sin_family = AF_INET;
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  address.sin_port = htons(8770);
  if (bind(server, reinterpret_cast<sockaddr *>(&address), sizeof address) != 0 || listen(server, 16) != 0) return 1;

  const std::string body = std::string(M3B_MARKER) + "\n";
  const std::string response = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: " + std::to_string(body.size()) +
                               "\r\nConnection: close\r\n\r\n" + body;
  for (;;) {
    int fd = accept(server, nullptr, nullptr);
    if (fd < 0) continue;
    timeval timeout{2, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout);
    // Read the request head before answering, so closing does not reset the connection over unread bytes.
    std::string request;
    char chunk[1024];
    while (request.find("\r\n\r\n") == std::string::npos && request.size() < 8192) {
      ssize_t n = recv(fd, chunk, sizeof chunk, 0);
      if (n <= 0) break;
      request.append(chunk, static_cast<size_t>(n));
    }
    send(fd, response.data(), response.size(), MSG_NOSIGNAL);
    close(fd);
  }
}
