// Command serve answers GET / on 127.0.0.1:8767 with the marker constant (M5-A hot reload, queue-go.json).
// The m3b-watch task restarts it when a .go file changes.
package main

import (
	"fmt"
	"log"
	"net/http"
)

func main() {
	http.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintln(w, marker)
	})
	log.Fatal(http.ListenAndServe("127.0.0.1:8767", nil))
}
