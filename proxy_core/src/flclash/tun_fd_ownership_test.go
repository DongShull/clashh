package main

import (
	"errors"
	"fmt"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"strings"
	"testing"
)

type fakeOwnedError struct{ err error }

func (e fakeOwnedError) Error() string       { return e.err.Error() }
func (e fakeOwnedError) Unwrap() error       { return e.err }
func (e fakeOwnedError) ClashHTUNFDOwned()   {}

type simFDTable struct {
	next   int
	owner  map[int]string
	closes map[int]int
}

func newSimFDTable() *simFDTable {
	return &simFDTable{
		next:   10,
		owner:  make(map[int]string),
		closes: make(map[int]int),
	}
}

func (f *simFDTable) alloc(label string) int {
	fd := f.next
	f.next++
	f.owner[fd] = label
	return fd
}

func (f *simFDTable) close(fd int) error {
	f.closes[fd]++
	delete(f.owner, fd)
	return nil
}

func (f *simFDTable) reuse(fd int, label string) {
	f.owner[fd] = label
}

func TestCloseUnownedTUNFD_BeforeOwnershipTransfer(t *testing.T) {
	fds := newSimFDTable()
	origFd := fds.alloc("os-vpn-orig")
	dupFd := fds.alloc("tun-dup")

	// Failure before sing_tun.Listener assigns l.tunIf: outer path must close dupFd once.
	closeUnownedTUNFD(dupFd, errors.New("parse dns-hijack failed"), fds.close)

	if fds.closes[dupFd] != 1 {
		t.Fatalf("dupFd close count = %d, want 1", fds.closes[dupFd])
	}
	if fds.closes[origFd] != 0 || fds.owner[origFd] != "os-vpn-orig" {
		t.Fatalf("origFd unexpectedly affected: closes=%d owner=%q", fds.closes[origFd], fds.owner[origFd])
	}
}

func TestCloseUnownedTUNFD_AfterOwnershipTransferDoesNotCloseReusedFD(t *testing.T) {
	fds := newSimFDTable()
	origFd := fds.alloc("os-vpn-orig")
	dupFd := fds.alloc("tun-dup")

	// Simulate sing_tun.Listener.Close() closing dupFd after l.tunIf = tunIf and tunStack.Start() fails.
	_ = fds.close(dupFd)
	// Simulate another goroutine immediately reusing the same fd number.
	fds.reuse(dupFd, "unrelated-socket")

	ownedErr := fakeOwnedError{err: errors.New("tun stack start failed")}
	wrappedErr := fmt.Errorf("start tun: %w", ownedErr)
	closeUnownedTUNFD(dupFd, wrappedErr, fds.close)

	if fds.closes[dupFd] != 1 {
		t.Fatalf("dupFd close count = %d, want 1 (must not double-close)", fds.closes[dupFd])
	}
	if fds.owner[dupFd] != "unrelated-socket" {
		t.Fatalf("reused fd was clobbered, owner=%q", fds.owner[dupFd])
	}
	if fds.owner[origFd] != "os-vpn-orig" {
		t.Fatalf("origFd unexpectedly affected, owner=%q", fds.owner[origFd])
	}
}

func TestCloseUnownedTUNFD_NilErrorDoesNotClose(t *testing.T) {
	fds := newSimFDTable()
	dupFd := fds.alloc("tun-dup")
	closeUnownedTUNFD(dupFd, nil, fds.close)
	if fds.closes[dupFd] != 0 {
		t.Fatalf("dupFd closed on nil error: %d", fds.closes[dupFd])
	}
}

func TestSingTunOverlayTransformsPinnedServerSource(t *testing.T) {
	const serverPath = "core/listener/sing_tun/server.go"
	if _, err := os.Stat(serverPath); os.IsNotExist(err) {
		t.Skip("core/ not initialized; skipping pinned sing_tun/server.go overlay check")
	}
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not available")
	}
	cmd := exec.Command(py, "-B", "-c",
		`import pathlib, prepare_ohos_tun_overlay as ov; `+
			`src = pathlib.Path("core/listener/sing_tun/server.go").read_text(); `+
			`print(ov.mihomo_sing_tun_fd_ownership(src), end="")`)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("mihomo_sing_tun_fd_ownership failed: %v\n%s", err, string(out))
	}
	transformed := string(out)
	if !strings.Contains(transformed, "if l.tunIf != nil {\n\t\t\t\terr = clashHTUNFDOwnedError{err: err}\n\t\t\t}") {
		t.Fatal("transformed server.go missing expected defer l.tunIf ownership wrap")
	}
	if _, err := parser.ParseFile(token.NewFileSet(), "server.go", transformed, parser.AllErrors); err != nil {
		t.Fatalf("transformed server.go failed Go syntax parse: %v", err)
	}
}
