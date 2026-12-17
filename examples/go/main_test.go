package main

import (
	"os"
	"strings"
	"testing"
)

func TestCanaryIsEmbedded(t *testing.T) {
	if strings.TrimSpace(canary) == "" {
		t.Fatal("canary.txt is empty")
	}
}

// The M12 e2e (T2) commits fail-canary.txt next to go.mod; its text becomes the failure message.
func TestFailsWithTheFailCanary(t *testing.T) {
	if b, err := os.ReadFile("fail-canary.txt"); err == nil {
		t.Fatal(strings.TrimSpace(string(b)))
	}
}
