package machine

import (
	"net"
	"os"
	"os/user"
	"slices"
	"strings"
)

// The addresses a machine is known by (Info.Addresses), so that what a person typed elsewhere (a
// vault item's server) can be matched to it: the host it was added with, the HostName its SSH
// alias stands for, and the IP its connection reached. This PC: its host name and the IPs of its
// network interfaces.

// addAddr appends a host or IP once, lower case, without brackets or a zone.
func addAddr(list []string, h string) []string {
	h = strings.ToLower(strings.Trim(strings.TrimSpace(h), "[]"))
	if i := strings.IndexByte(h, '%'); i >= 0 {
		h = h[:i]
	}
	if h == "" || slices.Contains(list, h) {
		return list
	}
	return append(list, h)
}

// sshAddresses: the configured host, what its alias resolves to, and the IP the connection
// reached (not through a jump host, whose connection's address is not the machine's).
func sshAddresses(c Config, t target, remote net.Addr, viaJump bool) []string {
	var out []string
	out = addAddr(out, c.Host)
	out = addAddr(out, t.hostName)
	if remote != nil && !viaJump {
		if h, _, err := net.SplitHostPort(remote.String()); err == nil {
			out = addAddr(out, h)
		}
	}
	return out
}

// localAddresses: This PC's host name and the IPs of its interfaces, loopback ones aside.
func localAddresses() []string {
	var out []string
	if h, err := os.Hostname(); err == nil {
		out = addAddr(out, h)
	}
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && !n.IP.IsLoopback() && !n.IP.IsLinkLocalUnicast() {
			out = addAddr(out, n.IP.String())
		}
	}
	return out
}

func currentUser() string {
	if u, err := user.Current(); err == nil {
		return u.Username
	}
	return ""
}
