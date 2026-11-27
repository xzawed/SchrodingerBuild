//go:build linux

// sbuild-guard runs a build or app command inside its container and stops it when the sbuild CLI
// goes quiet (M3-A design 5.9). Docker's --init is PID 1 and reaps; this guard is its child and the
// command is the guard's child, in its own process group. When the guard exits, the container ends,
// and with it the tmpfs volume that holds the plaintext.
package main

import (
	"bufio"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

const (
	stopExitCode  = 143 // 128 + SIGTERM, whatever the child did
	usageExitCode = 2
	usage         = "usage: sbuild-guard [-deadline <duration>] [-grace <duration>] -- <cmd> [args...]"
)

// run starts the command after "--" and returns the exit code for the guard process. It stops the
// command at EOF or "stop" on stdin, when no "ping" line arrives within -deadline, or on a value
// from signals.
func run(args []string, stdin io.Reader, stderr io.Writer, signals <-chan os.Signal) int {
	flags := flag.NewFlagSet("sbuild-guard", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	deadline := flags.Duration("deadline", 60*time.Second, "stop when no ping arrives for this long")
	grace := flags.Duration("grace", 10*time.Second, "time between SIGTERM and SIGKILL")
	if err := flags.Parse(args); err != nil || len(flags.Args()) == 0 || *deadline <= 0 || *grace < 0 {
		fmt.Fprintln(stderr, usage)
		return usageExitCode
	}
	command := flags.Args()

	devNull, err := os.Open(os.DevNull)
	if err != nil {
		fmt.Fprintln(stderr, "sbuild-guard: cannot open /dev/null")
		return 1
	}
	child := exec.Command(command[0], command[1:]...)
	child.Stdin = devNull
	child.Stdout = os.Stdout
	child.Stderr = os.Stderr
	child.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	err = child.Start()
	devNull.Close()
	if err != nil {
		// The command line is configuration; keep it out of the message.
		fmt.Fprintln(stderr, "sbuild-guard: cannot start the command")
		return 127
	}

	childDone := make(chan error, 1)
	go func() { childDone <- child.Wait() }()
	pings := make(chan struct{}, 1)
	stops := make(chan string, 1)
	go readCommands(stdin, pings, stops)

	timer := time.NewTimer(*deadline)
	defer timer.Stop()
	for {
		select {
		case err := <-childDone:
			return exitCode(err, stderr)
		case reason := <-stops:
			// The command's own exit, if it is already queued, wins over a stop that raced it.
			if code, done := exited(childDone, stderr); done {
				return code
			}
			return stop(reason, child.Process.Pid, *grace, childDone, stderr)
		case <-signals:
			if code, done := exited(childDone, stderr); done {
				return code
			}
			return stop("signal", child.Process.Pid, *grace, childDone, stderr)
		case <-pings:
			timer.Reset(*deadline)
		case <-timer.C:
			// A ping or the child's exit that is already queued wins over this tick.
			select {
			case err := <-childDone:
				return exitCode(err, stderr)
			case <-pings:
				timer.Reset(*deadline)
			default:
				return stop("deadline", child.Process.Pid, *grace, childDone, stderr)
			}
		}
	}
}

// readCommands turns stdin lines into pings and a stop reason. Anything else on a line is ignored.
func readCommands(stdin io.Reader, pings chan<- struct{}, stops chan<- string) {
	lines := bufio.NewScanner(stdin)
	for lines.Scan() {
		switch strings.TrimSpace(lines.Text()) {
		case "ping":
			select {
			case pings <- struct{}{}:
			default:
			}
		case "stop":
			offer(stops, "stop")
			return
		}
	}
	offer(stops, "eof")
}

// exited reports the command's exit code when its exit is already queued, without waiting.
func exited(childDone <-chan error, stderr io.Writer) (int, bool) {
	select {
	case err := <-childDone:
		return exitCode(err, stderr), true
	default:
		return 0, false
	}
}

func offer(stops chan<- string, reason string) {
	select {
	case stops <- reason:
	default:
	}
}

// stop sends SIGTERM to the command's process group, SIGKILL after grace, and waits for the child.
func stop(reason string, pid int, grace time.Duration, childDone <-chan error, stderr io.Writer) int {
	fmt.Fprintf(stderr, "sbuild-guard: stop %s\n", reason)
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	graceTimer := time.NewTimer(grace)
	defer graceTimer.Stop()
	select {
	case <-childDone:
	case <-graceTimer.C:
		// Do not signal a group whose leader was reaped in the same instant: its id may be reused.
		select {
		case <-childDone:
		default:
			_ = syscall.Kill(-pid, syscall.SIGKILL)
			<-childDone
		}
	}
	return stopExitCode
}

func exitCode(err error, stderr io.Writer) int {
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if status, ok := exitErr.Sys().(syscall.WaitStatus); ok {
			if status.Signaled() {
				return 128 + int(status.Signal())
			}
			return status.ExitStatus()
		}
		return exitErr.ExitCode()
	}
	fmt.Fprintln(stderr, "sbuild-guard: lost track of the command")
	return 1
}
