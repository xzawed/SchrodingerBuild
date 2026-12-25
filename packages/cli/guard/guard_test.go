//go:build linux

package main

import (
	"bytes"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The test binary doubles as the guard so that main() and its signal wiring are tested too.
func TestMain(m *testing.M) {
	if os.Getenv("SBUILD_GUARD_AS_MAIN") == "1" {
		main()
		return
	}
	os.Exit(m.Run())
}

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

func TestSignaledChildExitsWith128PlusSignal(t *testing.T) {
	g := start(t, "-deadline", "5s", "--", "sh", "-c", "kill -USR1 $$")
	if code := g.wait(t, 3*time.Second); code != 128+int(syscall.SIGUSR1) {
		t.Fatalf("exit code = %d, want %d", code, 128+int(syscall.SIGUSR1))
	}
}

func TestStartFailureIs127WithAFixedMessage(t *testing.T) {
	g := start(t, "-deadline", "5s", "--", "/nonexistent/sbuild-missing-command", "--secret-flag")
	if code := g.wait(t, 3*time.Second); code != 127 {
		t.Fatalf("exit code = %d, want 127", code)
	}
	if got := g.stderr.String(); got != "sbuild-guard: cannot start the command\n" {
		t.Fatalf("stderr = %q", got)
	}
}

// beats is the size of the file a test's process appends to; 0 when it is not there yet. The process
// must append, not rewrite: on a busy disk a rewritten file is empty for much of the time, and two
// empty reads look like a process that stopped.
func beats(path string) int64 {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return info.Size()
}

// beatsPast waits until the file has grown past size and reports whether it did.
func beatsPast(path string, size int64, within time.Duration) bool {
	for until := time.Now().Add(within); time.Now().Before(until); time.Sleep(10 * time.Millisecond) {
		if beats(path) > size {
			return true
		}
	}
	return false
}

func TestStopEndsTheWholeProcessGroup(t *testing.T) {
	// A grandchild in the background keeps writing; a stop must end it, not only the shell.
	beat := filepath.Join(t.TempDir(), "beat")
	g := start(t, "-deadline", "30s", "-grace", "1s", "--", "sh", "-c",
		`(while true; do echo beat >> "$1"; sleep 0.05; done) & wait`, "sh", beat)
	if !beatsPast(beat, 0, 10*time.Second) {
		t.Fatal("the grandchild never started writing")
	}
	if !beatsPast(beat, beats(beat), 10*time.Second) {
		t.Fatal("the grandchild did not keep writing")
	}
	g.send(t, "stop")
	if code := g.wait(t, 3*time.Second); code != 143 {
		t.Fatalf("exit code = %d, want 143", code)
	}
	// One append may have been under way when the signal came; a survivor makes about six in this time.
	if beatsPast(beat, beats(beat)+int64(len("beat\n")), 300*time.Millisecond) {
		t.Fatal("the grandchild kept running after the stop")
	}
}

func TestGraceWaitsBeforeSIGKILL(t *testing.T) {
	// The direct child ignores SIGTERM and has no grandchild, so only SIGKILL after the grace ends it.
	g := start(t, "-deadline", "30s", "-grace", "300ms", "--", "sh", "-c", `trap "" TERM; while true; do :; done`)
	time.Sleep(100 * time.Millisecond)
	began := time.Now()
	g.send(t, "stop")
	time.Sleep(150 * time.Millisecond)
	select {
	case code := <-g.done:
		t.Fatalf("exited with %d before the grace ran out", code)
	default:
	}
	if code := g.wait(t, 2*time.Second); code != 143 {
		t.Fatalf("exit code = %d, want 143", code)
	}
	if elapsed := time.Since(began); elapsed < 250*time.Millisecond {
		t.Fatalf("SIGKILL after %v, before the 300ms grace", elapsed)
	}
}

func TestDeadlineCountsFromTheLastPing(t *testing.T) {
	g := start(t, "-deadline", "300ms", "-grace", "1s", "--", "sleep", "30")
	for i := 0; i < 6; i++ {
		g.send(t, "ping")
		time.Sleep(100 * time.Millisecond)
	}
	lastPing := time.Now()
	if code := g.wait(t, 2*time.Second); code != 143 {
		t.Fatalf("exit code = %d, want 143", code)
	}
	if elapsed := time.Since(lastPing); elapsed < 150*time.Millisecond || elapsed > time.Second {
		t.Fatalf("stopped %v after the last ping, want about the 300ms deadline", elapsed)
	}
	if !strings.Contains(g.stderr.String(), "sbuild-guard: stop deadline") {
		t.Fatalf("stderr = %q", g.stderr.String())
	}
}

func TestOtherLinesNeitherPingNorStop(t *testing.T) {
	began := time.Now()
	g := start(t, "-deadline", "300ms", "-grace", "1s", "--", "sleep", "30")
	// Keep sending other lines for well past the deadline: if they counted as pings it would never fire.
	go func() {
		lines := []string{"", "nope", " stopped", "PING"}
		for i := 0; time.Since(began) < 2*time.Second; i++ {
			if _, err := io.WriteString(g.stdin, lines[i%len(lines)]+"\n"); err != nil {
				return
			}
			time.Sleep(60 * time.Millisecond)
		}
	}()
	if code := g.wait(t, 3*time.Second); code != 143 {
		t.Fatalf("exit code = %d, want 143", code)
	}
	if elapsed := time.Since(began); elapsed < 250*time.Millisecond || elapsed > 700*time.Millisecond {
		t.Fatalf("stopped after %v, want the 300ms deadline neither cut short nor extended", elapsed)
	}
	if !strings.Contains(g.stderr.String(), "sbuild-guard: stop deadline") {
		t.Fatalf("stderr = %q", g.stderr.String())
	}
}

func TestMainStopsOnSIGINT(t *testing.T) {
	cmd := exec.Command(os.Args[0], "-deadline", "30s", "-grace", "1s", "--", "sleep", "30")
	cmd.Env = append(os.Environ(), "SBUILD_GUARD_AS_MAIN=1")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	if err := cmd.Process.Signal(syscall.SIGINT); err != nil {
		t.Fatal(err)
	}
	err = cmd.Wait()
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 143 {
		t.Fatalf("wait = %v, want exit code 143", err)
	}
	if !strings.Contains(stderr.String(), "sbuild-guard: stop signal") {
		t.Fatalf("stderr = %q", stderr.String())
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
