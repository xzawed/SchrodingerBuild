// GET / on 0.0.0.0:8085 answers body() as text/plain; anything else is 404. POSIX sockets only, one connection at
// a time. SIGTERM ends the accept loop.
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include <cerrno>
#include <csignal>
#include <string>

#include "body.h"

namespace {

volatile std::sig_atomic_t stopping = 0;
volatile std::sig_atomic_t listening = -1;

// shutdown() is async-signal-safe. On Linux it makes a blocked accept() fail, and every later one too, so a SIGTERM
// that lands between the loop's check and accept() still ends the loop.
void onTerm(int) {
  int saved = errno;
  stopping = 1;
  if (listening >= 0) shutdown(listening, SHUT_RDWR);
  errno = saved;
}

void answer(int fd) {
  // A client that connects and sends nothing must not hold the only connection slot.
  timeval timeout{5, 0};
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout);
  // Read the whole request head (at most 8 KiB): it can arrive in more than one piece.
  std::string request;
  char chunk[1024];
  while (request.find("\r\n\r\n") == std::string::npos && request.size() < 8192) {
    ssize_t n = recv(fd, chunk, sizeof chunk, 0);
    if (n <= 0) break;
    request.append(chunk, static_cast<size_t>(n));
  }
  std::string response;
  if (request.rfind("GET / ", 0) == 0) {
    std::string text = body();
    response = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: " + std::to_string(text.size()) +
               "\r\nConnection: close\r\n\r\n" + text;
  } else {
    response = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
  }
  send(fd, response.data(), response.size(), MSG_NOSIGNAL);
}

}  // namespace

int main() {
  struct sigaction term {};
  term.sa_handler = onTerm;  // No SA_RESTART, so a blocked accept() returns on SIGTERM.
  sigaction(SIGTERM, &term, nullptr);

  int server = socket(AF_INET, SOCK_STREAM, 0);
  if (server < 0) return 1;
  int on = 1;
  setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
  sockaddr_in address{};
  address.sin_family = AF_INET;
  address.sin_addr.s_addr = htonl(INADDR_ANY);
  address.sin_port = htons(8085);
  if (bind(server, reinterpret_cast<sockaddr *>(&address), sizeof address) != 0 || listen(server, 16) != 0) return 1;
  listening = server;

  while (!stopping) {
    int fd = accept(server, nullptr, nullptr);
    if (fd < 0) {
      if (stopping) break;
      if (errno == EINTR || errno == ECONNABORTED) continue;
      return 1;  // Any other error would repeat at once: stop instead of spinning.
    }
    answer(fd);
    close(fd);
  }
  close(server);
  return 0;
}
