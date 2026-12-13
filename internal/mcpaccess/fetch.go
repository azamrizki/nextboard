package mcpaccess

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"time"
)

const (
	fetchTimeout = 5 * time.Second
	fetchLimit   = 64 << 10
)

// cgnat is 100.64.0.0/10 (Tailscale's addresses among them): not public.
var cgnat = netip.MustParsePrefix("100.64.0.0/10")

// publicAddr reports whether an address is on the public internet.
func publicAddr(a netip.Addr) bool {
	a = a.Unmap()
	return a.IsValid() && a.IsGlobalUnicast() && !a.IsPrivate() && !a.IsLoopback() && !a.IsLinkLocalUnicast() &&
		!cgnat.Contains(a) && !a.IsMulticast() && !a.IsUnspecified()
}

// safeFetch reads a client ID metadata document: https only, every address it connects to public
// (no loopback, private, link-local or CGNAT: the hub sits on a private network), no redirects,
// 5 seconds and 64 KB at most.
func safeFetch(raw string) ([]byte, error) {
	dialer := &net.Dialer{Timeout: fetchTimeout, Control: nil}
	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			if err != nil {
				return nil, err
			}
			for _, ip := range ips {
				if !publicAddr(ip) {
					return nil, fmt.Errorf("%s is not a public address", host)
				}
			}
			if len(ips) == 0 {
				return nil, errors.New("no address")
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].String(), port))
		},
		TLSHandshakeTimeout:   fetchTimeout,
		ResponseHeaderTimeout: fetchTimeout,
	}
	defer tr.CloseIdleConnections()
	c := &http.Client{Transport: tr, Timeout: fetchTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirects are not followed") }}
	req, err := http.NewRequest(http.MethodGet, raw, nil)
	if err != nil {
		return nil, err
	}
	if req.URL.Scheme != "https" {
		return nil, errors.New("not https")
	}
	req.Header.Set("Accept", "application/json")
	resp, err := c.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, fetchLimit+1))
	if err != nil {
		return nil, err
	}
	if len(b) > fetchLimit {
		return nil, errors.New("larger than 64 KB")
	}
	return b, nil
}
