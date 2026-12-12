// GET / on 0.0.0.0:8085 answers body() as text/plain; anything else is 404. POSIX sockets only, one connection at
// a time. SIGTERM ends the accept loop.
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include <csignal>
#include <cstring>
#include <string>

#include "body.h"

namespace {

volatile std::sig_atomic_t stopping = 0;

void onTerm(int) { stopping = 1; }

void answer(int fd) {
  // A client that connects and sends nothing must not hold the only connection slot.
  timeval timeout{5, 0};
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout);
  char request[1024];
  ssize_t n = recv(fd, request, sizeof request - 1, 0);
  if (n <= 0) return;
  request[n] = '\0';
  std::string response;
  if (std::strncmp(request, "GET / ", 6) == 0) {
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

  while (!stopping) {
    int fd = accept(server, nullptr, nullptr);
    if (fd < 0) continue;
    answer(fd);
    close(fd);
  }
  close(server);
  return 0;
}
