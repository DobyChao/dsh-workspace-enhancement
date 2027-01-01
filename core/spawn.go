package main

import (
	"encoding/base64"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// defaultSpawnWaitDelay bounds how long cmd.Wait waits for stdout/stderr pipes
// to hit EOF after the direct child exits (e.g. a detached descendant that
// inherited stdout/stderr). Normal commands close their pipes on exit, so this
// delay is never incurred on the normal path.
const defaultSpawnWaitDelay = 2 * time.Second

type spawnProc struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
}

type spawnHub struct {
	mu        sync.Mutex
	next      atomic.Int64
	procs     map[string]*spawnProc
	binDir    string
	waitDelay time.Duration
	writeEv   func(job, method string, payload any)
}

type spawnEventWriter struct {
	hub    *spawnHub
	job    string
	method string
}

func (w *spawnEventWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	w.hub.writeEv(w.job, w.method, map[string]any{
		"job": w.job,
		"b64": base64.StdEncoding.EncodeToString(p),
	})
	return len(p), nil
}

func newSpawnHub(binDir string, writeEv func(job, method string, payload any)) *spawnHub {
	return &spawnHub{
		procs:     map[string]*spawnProc{},
		binDir:    binDir,
		waitDelay: defaultSpawnWaitDelay,
		writeEv:   writeEv,
	}
}

func (h *spawnHub) start(argv []string, cwd string, env map[string]string) (string, error) {
	if len(argv) == 0 {
		return "", errBadArgv
	}
	job := itoa(h.next.Add(1))
	file := resolveSpawnFile(h.binDir, argv[0])
	cmd := exec.Command(file, argv[1:]...)
	if cwd != "" {
		cmd.Dir = cwd
	}
	cmd.Env = os.Environ()
	if h.binDir != "" {
		replaced := false
		for i, e := range cmd.Env {
			if strings.HasPrefix(e, "PATH=") {
				cmd.Env[i] = "PATH=" + h.binDir + string(os.PathListSeparator) + strings.TrimPrefix(e, "PATH=")
				replaced = true
				break
			}
		}
		if !replaced {
			cmd.Env = append(cmd.Env, "PATH="+h.binDir)
		}
	}
	for k, v := range env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return "", err
	}
	// Stream stdout/stderr via io.Writer rather than StdoutPipe/StderrPipe so
	// cmd.Wait() waits for os/exec's internal copy goroutines to drain all
	// buffered output before returning and emitting spawn.exit. WaitDelay caps
	// the drain window if a detached descendant keeps the pipe write end open.
	cmd.Stdout = &spawnEventWriter{hub: h, job: job, method: "spawn.stdout"}
	cmd.Stderr = &spawnEventWriter{hub: h, job: job, method: "spawn.stderr"}
	if h.waitDelay > 0 {
		cmd.WaitDelay = h.waitDelay
	} else {
		cmd.WaitDelay = defaultSpawnWaitDelay
	}
	// BUG-9: the child becomes its own process-group leader, so terminate can
	// kill the WHOLE group. Without this, kill(pid) only removes the direct
	// child (the shell) and the user's actual task survives server-side.
	setProcessGroup(cmd)
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return "", err
	}
	h.mu.Lock()
	h.procs[job] = &spawnProc{cmd: cmd, stdin: stdin}
	h.mu.Unlock()
	go func() {
		waitErr := cmd.Wait()
		_ = stdin.Close()
		exit := 0
		if waitErr != nil {
			var ee *exec.ExitError
			if errors.As(waitErr, &ee) {
				exit = ee.ExitCode()
			} else if errors.Is(waitErr, exec.ErrWaitDelay) && cmd.ProcessState != nil {
				exit = cmd.ProcessState.ExitCode()
			} else {
				exit = 1
			}
		}
		h.mu.Lock()
		delete(h.procs, job)
		h.mu.Unlock()
		h.writeEv(job, "spawn.exit", map[string]any{"job": job, "exitCode": exit, "signal": nil})
	}()
	return job, nil
}

func (h *spawnHub) terminate(job string) {
	h.mu.Lock()
	p := h.procs[job]
	h.mu.Unlock()
	if p == nil || p.cmd == nil || p.cmd.Process == nil {
		return
	}
	// BUG-9: kill the process GROUP first (argv is usually a shell — its
	// children are the real task); fall back to the direct child only when a
	// group kill is impossible (non-unix build) or fails.
	if !killProcessGroup(p.cmd.Process.Pid) {
		_ = p.cmd.Process.Kill()
	}
}

func (h *spawnHub) stdin(job string, data []byte) {
	h.mu.Lock()
	p := h.procs[job]
	h.mu.Unlock()
	if p != nil && p.stdin != nil && len(data) > 0 {
		_, _ = p.stdin.Write(data)
	}
}

func exeBinDir() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return filepath.Join(filepath.Dir(exe), "bin")
}

// resolveSpawnFile prefers a same-named file in the bundled bin/ directory.
// exec.Command's LookPath uses the parent process PATH, not cmd.Env, so PATH
// prepend alone would miss bundled rg/bwrap.
func resolveSpawnFile(binDir, file string) string {
	if binDir == "" || strings.ContainsAny(file, `/\`) {
		return file
	}
	candidate := filepath.Join(binDir, file)
	if _, err := os.Stat(candidate); err == nil {
		return candidate
	}
	return file
}

func itoa(n int64) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}
