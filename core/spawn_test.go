package main

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestSpawnHelperProcess is a cross-platform child entry point invoked by the
// spawnHub tests below via os.Args[0]. It exits immediately when invoked as a
// regular unit test.
func TestSpawnHelperProcess(t *testing.T) {
	mode := os.Getenv("DSW_CORE_SPAWN_HELPER")
	if mode == "" {
		return
	}
	switch mode {
	case "short":
		token := os.Getenv("DSW_CORE_SPAWN_TOKEN")
		_, _ = fmt.Fprintf(os.Stdout, "out:%s\n", token)
		_, _ = fmt.Fprintf(os.Stderr, "err:%s\n", token)
		os.Exit(0)
	case "large-exit7":
		chunk := bytes.Repeat([]byte("A"), 100*1024)
		errChunk := bytes.Repeat([]byte("E"), 100*1024)
		_, _ = os.Stdout.Write(chunk)
		_, _ = os.Stderr.Write(errChunk)
		os.Exit(7)
	case "echo-stdin":
		data, _ := io.ReadAll(os.Stdin)
		_, _ = os.Stdout.Write(data)
		os.Exit(0)
	case "sleep":
		time.Sleep(30 * time.Second)
		os.Exit(0)
	default:
		os.Exit(2)
	}
}

type recordedJob struct {
	mu           sync.Mutex
	stdout       bytes.Buffer
	stderr       bytes.Buffer
	exited       bool
	exitCode     int
	outAfterExit int
	done         chan struct{}
}

func newRecordedJob() *recordedJob {
	return &recordedJob{done: make(chan struct{})}
}

func recordHubEvent(mu *sync.Mutex, jobs map[string]*recordedJob, job, method string, payload any) {
	mu.Lock()
	rec := jobs[job]
	if rec == nil {
		rec = newRecordedJob()
		jobs[job] = rec
	}
	mu.Unlock()

	m, _ := payload.(map[string]any)
	rec.mu.Lock()
	defer rec.mu.Unlock()
	switch method {
	case "spawn.stdout", "spawn.stderr":
		if rec.exited {
			rec.outAfterExit++
		}
		if b64, ok := m["b64"].(string); ok {
			raw, err := base64.StdEncoding.DecodeString(b64)
			if err == nil {
				if method == "spawn.stdout" {
					rec.stdout.Write(raw)
				} else {
					rec.stderr.Write(raw)
				}
			}
		}
	case "spawn.exit":
		if code, ok := m["exitCode"].(int); ok {
			rec.exitCode = code
		}
		if !rec.exited {
			rec.exited = true
			close(rec.done)
		}
	}
}

func getRecordedJob(mu *sync.Mutex, jobs map[string]*recordedJob, job string) *recordedJob {
	mu.Lock()
	defer mu.Unlock()
	rec := jobs[job]
	if rec == nil {
		rec = newRecordedJob()
		jobs[job] = rec
	}
	return rec
}

func helperArgv() []string {
	return []string{os.Args[0], "-test.run=^TestSpawnHelperProcess$"}
}

// TestSpawnShortOutputNoDropStress reproduces the StdoutPipe/StderrPipe vs
// cmd.Wait() race across 200 rapid short-lived executions: every single run
// must emit complete stdout and stderr BEFORE spawn.exit.
func TestSpawnShortOutputNoDropStress(t *testing.T) {
	const runs = 200
	var mu sync.Mutex
	jobs := map[string]*recordedJob{}
	h := newSpawnHub("", func(job, method string, payload any) {
		recordHubEvent(&mu, jobs, job, method, payload)
	})

	for i := 0; i < runs; i++ {
		token := fmt.Sprintf("tok-%03d", i)
		job, err := h.start(helperArgv(), "", map[string]string{
			"DSW_CORE_SPAWN_HELPER": "short",
			"DSW_CORE_SPAWN_TOKEN":  token,
		})
		if err != nil {
			t.Fatalf("run %d start: %v", i, err)
		}
		rec := getRecordedJob(&mu, jobs, job)
		select {
		case <-rec.done:
		case <-time.After(10 * time.Second):
			t.Fatalf("run %d timed out waiting for spawn.exit", i)
		}
		rec.mu.Lock()
		gotOut := rec.stdout.String()
		gotErr := rec.stderr.String()
		gotCode := rec.exitCode
		after := rec.outAfterExit
		rec.mu.Unlock()
		wantOut := "out:" + token + "\n"
		wantErr := "err:" + token + "\n"
		if after != 0 {
			t.Fatalf("run %d received %d output event(s) after spawn.exit", i, after)
		}
		if gotCode != 0 {
			t.Fatalf("run %d exitCode=%d want 0", i, gotCode)
		}
		if gotOut != wantOut {
			t.Fatalf("run %d stdout=%q want %q", i, gotOut, wantOut)
		}
		if gotErr != wantErr {
			t.Fatalf("run %d stderr=%q want %q", i, gotErr, wantErr)
		}
	}
}

// TestSpawnLargeOutputAndNonZeroExit verifies 100 KiB stdout + 100 KiB stderr
// and non-zero exit code 7 are delivered intact and in order across 25 runs.
func TestSpawnLargeOutputAndNonZeroExit(t *testing.T) {
	const runs = 25
	wantOut := strings.Repeat("A", 100*1024)
	wantErr := strings.Repeat("E", 100*1024)
	var mu sync.Mutex
	jobs := map[string]*recordedJob{}
	h := newSpawnHub("", func(job, method string, payload any) {
		recordHubEvent(&mu, jobs, job, method, payload)
	})

	for i := 0; i < runs; i++ {
		job, err := h.start(helperArgv(), "", map[string]string{
			"DSW_CORE_SPAWN_HELPER": "large-exit7",
		})
		if err != nil {
			t.Fatalf("run %d start: %v", i, err)
		}
		rec := getRecordedJob(&mu, jobs, job)
		select {
		case <-rec.done:
		case <-time.After(15 * time.Second):
			t.Fatalf("run %d timed out waiting for spawn.exit", i)
		}
		rec.mu.Lock()
		gotOut := rec.stdout.String()
		gotErr := rec.stderr.String()
		gotCode := rec.exitCode
		after := rec.outAfterExit
		rec.mu.Unlock()
		if after != 0 {
			t.Fatalf("run %d received %d output event(s) after spawn.exit", i, after)
		}
		if gotCode != 7 {
			t.Fatalf("run %d exitCode=%d want 7", i, gotCode)
		}
		if len(gotOut) != len(wantOut) || gotOut != wantOut {
			t.Fatalf("run %d stdout len=%d want %d", i, len(gotOut), len(wantOut))
		}
		if len(gotErr) != len(wantErr) || gotErr != wantErr {
			t.Fatalf("run %d stderr len=%d want %d", i, len(gotErr), len(wantErr))
		}
	}
}

// TestSpawnTerminateEmitsExitPromptly verifies terminate() stops a long-running
// child and triggers spawn.exit without hanging on output writers.
func TestSpawnTerminateEmitsExitPromptly(t *testing.T) {
	var mu sync.Mutex
	jobs := map[string]*recordedJob{}
	h := newSpawnHub("", func(job, method string, payload any) {
		recordHubEvent(&mu, jobs, job, method, payload)
	})

	job, err := h.start(helperArgv(), "", map[string]string{
		"DSW_CORE_SPAWN_HELPER": "sleep",
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	rec := getRecordedJob(&mu, jobs, job)
	time.Sleep(100 * time.Millisecond)
	h.terminate(job)
	select {
	case <-rec.done:
	case <-time.After(5 * time.Second):
		t.Fatal("terminated process did not emit spawn.exit within 5s")
	}
}
