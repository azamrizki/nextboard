package dbx

import (
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// sshdForLite starts a throwaway OpenSSH sshd on loopback that lets the current user in with a
// new key; it gives the port, the private key and the host key's fingerprint.
func sshdForLite(t *testing.T) (port int, key, fingerprint string) {
	t.Helper()
	if _, err := os.Stat("/usr/sbin/sshd"); err != nil {
		t.Skip("no sshd here")
	}
	dir := t.TempDir()
	for _, k := range []string{"hostkey", "user"} {
		if out, err := exec.Command("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", filepath.Join(dir, k)).CombinedOutput(); err != nil {
			t.Fatalf("ssh-keygen: %v %s", err, out)
		}
	}
	pub, _ := os.ReadFile(filepath.Join(dir, "user.pub"))
	if err := os.WriteFile(filepath.Join(dir, "authorized_keys"), pub, 0o600); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port = ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	cfg := fmt.Sprintf("Port %d\nListenAddress 127.0.0.1\nHostKey %s/hostkey\nPidFile %s/sshd.pid\nAuthorizedKeysFile %s/authorized_keys\nUsePAM no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPubkeyAuthentication yes\nStrictModes no\n", port, dir, dir, dir)
	if err := os.WriteFile(filepath.Join(dir, "sshd_config"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/usr/sbin/sshd", "-D", "-e", "-f", filepath.Join(dir, "sshd_config"))
	if err := cmd.Start(); err != nil {
		t.Skipf("sshd does not start: %v", err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	up := false
	for i := 0; i < 50 && !up; i++ {
		if c, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", port)); err == nil {
			c.Close()
			up = true
		} else {
			time.Sleep(100 * time.Millisecond)
		}
	}
	if !up {
		t.Skip("sshd does not listen")
	}
	b, _ := os.ReadFile(filepath.Join(dir, "user"))
	hp, _ := os.ReadFile(filepath.Join(dir, "hostkey.pub"))
	hk, _, _, _, err := ssh.ParseAuthorizedKey(hp)
	if err != nil {
		t.Fatal(err)
	}
	return port, string(b), ssh.FingerprintSHA256(hk)
}

// TestSQLiteOverSSH reads and edits a file on a server with its sqlite3, through the
// connection's own SSH tunnel (a real sshd on loopback).
func TestSQLiteOverSSH(t *testing.T) {
	if os.Getenv("NEXTBOARD_SSHD_TEST") == "" {
		t.Skip("set NEXTBOARD_SSHD_TEST=1 to run the sshd tests")
	}
	needSQLite3(t)
	ctx := context.Background()
	port, key, fp := sshdForLite(t)
	me, err := user.Current()
	if err != nil {
		t.Fatal(err)
	}
	f := liteFile(t)
	s, _ := testStore(t)
	svc := NewService(s)
	defer svc.Close()
	reach := Reach{Kind: ReachSSH, Hops: []Hop{{Host: "127.0.0.1", Port: port, User: me.Username, Auth: AuthKey, HostKey: fp}}}
	c := Connection{ProjectID: "p_ab12cd34ef", Name: "shop", Driver: SQLite, File: f, Reach: reach, Security: Security{AutoCommit: true}}

	r, err := svc.Test(ctx, c, Secrets{HopKeys: []*string{&key}}, "")
	if err != nil || !r.OK || r.Tables != 3 || !strings.Contains(r.Version, "sqlite3") || len(r.Hops) != 1 || len(r.Databases) != 1 {
		t.Fatalf("test %+v %v", r, err)
	}
	gone := c
	gone.File = f + ".gone"
	if r, _ := svc.Test(ctx, gone, Secrets{HopKeys: []*string{&key}}, ""); r.OK || !strings.Contains(r.Error, "no such file on the server") {
		t.Errorf("a missing file: %+v", r)
	}

	saved, err := s.Add(c, Secrets{HopKeys: []*string{&key}})
	if err != nil {
		t.Fatal(err)
	}
	e, schema, err := svc.SQLFor(ctx, saved, "main", "")
	if err != nil || schema != "main" {
		t.Fatalf("engine %q %v", schema, err)
	}
	if st := svc.StatusOf(saved.ID); !st.Connected || !st.Tunnel {
		t.Errorf("status %+v", st)
	}
	testLiteSchema(t, e)
	testLiteRows(t, e)

	// cancelling ends sqlite3 on the server
	done := make(chan []Result)
	go func() {
		out, _ := e.Run(ctx, RunOpts{Session: "long", SQL: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c"})
		done <- out
	}()
	time.Sleep(500 * time.Millisecond)
	running := func() []byte {
		out, _ := exec.Command("pgrep", "-f", "sqlite3 -batch -init /dev/null.*"+filepath.Base(f)).Output()
		return out
	}
	if len(running()) == 0 {
		t.Error("no sqlite3 runs on the server")
	}
	e.Cancel("long")
	select {
	case out := <-done:
		if out[0].Error != "stopped" {
			t.Errorf("cancelled: %+v", out[0])
		}
	case <-time.After(10 * time.Second):
		t.Fatal("still running after cancel")
	}
	time.Sleep(500 * time.Millisecond)
	if out := running(); len(out) > 0 {
		t.Errorf("sqlite3 still runs on the server: %s", out)
	}
}
