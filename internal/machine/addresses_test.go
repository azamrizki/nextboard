package machine

import (
	"net"
	"slices"
	"testing"
)

func TestSSHAddresses(t *testing.T) {
	c := Config{SSHConfigHost: "web-2"}
	tg := target{alias: "web-2", hostName: "203.0.113.10"}
	remote := &net.TCPAddr{IP: net.ParseIP("203.0.113.10"), Port: 22}
	if got := sshAddresses(c, tg, remote, false); !slices.Equal(got, []string{"203.0.113.10"}) {
		t.Fatalf("alias: %v", got)
	}
	c = Config{Host: "Prod.Example.COM"}
	tg = target{hostName: "Prod.Example.COM"}
	remote = &net.TCPAddr{IP: net.ParseIP("2001:db8::1"), Port: 22}
	if got := sshAddresses(c, tg, remote, false); !slices.Equal(got, []string{"prod.example.com", "2001:db8::1"}) {
		t.Fatalf("host: %v", got)
	}
	// through a jump host the connection's address is the jump's
	if got := sshAddresses(c, tg, &net.TCPAddr{IP: net.ParseIP("198.51.100.7")}, true); !slices.Equal(got, []string{"prod.example.com"}) {
		t.Fatalf("jump: %v", got)
	}
}

func TestLocalInfoAddresses(t *testing.T) {
	in := NewLocal(Config{}).Info()
	if in.LoginUser == "" {
		t.Fatal("no login user")
	}
	for _, a := range in.Addresses {
		if ip := net.ParseIP(a); ip != nil && ip.IsLoopback() {
			t.Fatalf("loopback %s listed", a)
		}
	}
}
