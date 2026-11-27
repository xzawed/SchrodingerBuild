//go:build linux

package main

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

type guardRun struct {
	stdin   *io.PipeWriter
	stderr  *bytes.Buffer
	signals chan os.Signal
	done    chan int
}

// start runs the guard in a goroutine; stderr may be read only after the exit code arrived.
func start(t *testing.T, args ...string) *guardRun {
	t.Helper()
	r, w := io.Pipe()
	g := &guardRun{stdin: w, stderr: &bytes.Buffer{}, signals: make(chan os.Signal, 1), done: make(chan int, 1)}
	go func() { g.done <- run(args, r, g.stderr, g.signals) }()
	t.Cleanup(func() { _ = w.Close() })
	return g
}

func (g *guardRun) send(t *testing.T, line string) {
	t.Helper()
	if _, err := io.WriteString(g.stdin, line+"\n"); err != nil {
		t.Fatalf("write %q: %v", line, err)
	}
}

func (g *guardRun) wait(t *testing.T, within time.Duration) int {
	t.Helper()
	select {
	case code := <-g.done:
		return code
	case <-time.After(within):
		t.Fatalf("the guard did not exit within %v", within)
		return -1
	}
}

func TestExitCodePassesThrough(t *testing.T) {
	g := start(t, "-deadline", "5s", "--", "sh", "-c", "exit 7")
	if code := g.wait(t, 3*time.Second); code != 7 {
		t.Fatalf("exit code = %d, want 7", code)
	}
}

func TestEOFStopsChild(t *testing.T) {
	g := start(t, "-deadline", "30s", "-grace", "1s", "--", "sleep", "30")
	time.Sleep(100 * time.Millisecond)
	_ = g.stdin.Close()
	if code := g.wait(t, time.Second); code != 143 {
		t.Fatalf("exit code = %d, want 143", code)
	}
	if !strings.Contains(g.stderr.String(), "sbuild-guard: stop eof") {
		t.Fatalf("stderr = %q", g.stderr.String())
	}
}

func TestDeadlineStopsChild(t *testing.T) {
	began := time.Now()
	g := start(t, "-deadline", "200ms", "-grace", "1s", "--", "sleep", "30")
	if code := g.wait(t, 2*time.Second); code != 143 {
		t.Fatalf("exit code = %d, want 143", code)
	}
	if elapsed := time.Since(began); elapsed < 150*time.Millisecond {
		t.Fatalf("stopped after %v, before the deadline", elapsed)
	}
	if !strings.Contains(g.stderr.String(), "sbuild-guard: stop deadline") {
		t.Fatalf("stderr = %q", g.stderr.String())
	}
}

func TestPingKeepsChildAlive(t *testing.T) {
	g := start(t, "-deadline", "200ms", "-grace", "1s", "--", "sleep", "30")
	for i := 0; i < 10; i++ {
		g.send(t, "ping")
		time.Sleep(50 * time.Millisecond)
	}
	select {
	case code := <-g.done:
		t.Fatalf("the guard exited with %d while pings kept arriving", code)
	default:
	}
	g.send(t, "stop")
	if code := g.wait(t, 2*time.Second); code != 143 {
		t.Fatalf("exit code = %d, want 143", code)
	}
	if !strings.Contains(g.stderr.String(), "sbuild-guard: stop stop") {
		t.Fatalf("stderr = %q", g.stderr.String())
	}
}

func TestGraceThenKill(t *testing.T) {
	g := start(t, "-deadline", "30s", "-grace", "200ms", "--", "sh", "-c", `trap "" TERM; sleep 30`)
	time.Sleep(100 * time.Millisecond)
	g.send(t, "stop")
	if code := g.wait(t, time.Second); code != 143 {
		t.Fatalf("exit code = %d, want 143", code)
	}
}

func TestSignalStopsChild(t *testing.T) {
	g := start(t, "-deadline", "30s", "-grace", "1s", "--", "sleep", "30")
	time.Sleep(100 * time.Millisecond)
	g.signals <- syscall.SIGTERM
	if code := g.wait(t, 2*time.Second); code != 143 {
		t.Fatalf("exit code = %d, want 143", code)
	}
	if !strings.Contains(g.stderr.String(), "sbuild-guard: stop signal") {
		t.Fatalf("stderr = %q", g.stderr.String())
	}
}

func TestChildStdinIsDevNull(t *testing.T) {
	// The child's stdout is the guard's own (the container's), so the child reports through a file.
	out := filepath.Join(t.TempDir(), "rc")
	g := start(t, "-deadline", "5s", "--", "sh", "-c", `read x; echo "rc=$?" > "$1"`, "sh", out)
	g.send(t, "ping")
	if code := g.wait(t, 3*time.Second); code != 0 {
		t.Fatalf("exit code = %d, want 0", code)
	}
	got, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(got)) != "rc=1" {
		t.Fatalf("child read from stdin: %q, want rc=1", got)
	}
}

func TestNoCommandIsUsageError(t *testing.T) {
	for _, args := range [][]string{{}, {"-deadline", "5s", "--"}, {"-deadline", "0s", "--", "true"}} {
		g := start(t, args...)
		if code := g.wait(t, time.Second); code != 2 {
			t.Fatalf("args %q: exit code = %d, want 2", args, code)
		}
	}
}
