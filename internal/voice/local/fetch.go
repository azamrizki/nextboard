package local

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// maxUnpacked bounds what an archive may unpack to, and maxEntries its number of entries.
const (
	maxUnpacked = 1 << 30
	maxEntries  = 50000
)

// ErrChecksum: a download is not the pinned file.
var ErrChecksum = errors.New("checksum does not match")

func (m *Manager) allowedURL(raw string) error {
	u, err := url.Parse(raw)
	if err == nil {
		if m.cfg.Hosts != nil {
			// tests: local servers, by host and port
			if slices.Contains(m.cfg.Hosts, u.Host) {
				return nil
			}
		} else if u.Scheme == "https" && u.Port() == "" && hostAllowed(u.Hostname()) {
			return nil
		}
	}
	return fmt.Errorf("refusing to download from %q", raw)
}

func hostAllowed(h string) bool {
	h = strings.ToLower(h)
	for _, a := range downloadHosts {
		if h == a || (strings.HasPrefix(a, ".") && strings.HasSuffix(h, a)) {
			return true
		}
	}
	return false
}

// download saves f as to, checking its size and SHA-256 as it goes. progress gets the bytes so far.
func (m *Manager) download(ctx context.Context, f File, to string, progress func(done int64)) error {
	if err := m.allowedURL(f.URL); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.URL, nil)
	if err != nil {
		return err
	}
	client := *m.cfg.Client
	// a redirect to a host not on the list is not followed
	client.CheckRedirect = func(r *http.Request, via []*http.Request) error {
		if len(via) > 5 {
			return errors.New("too many redirects")
		}
		return m.allowedURL(r.URL.String())
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("downloading %s failed: %w", f.Name, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("downloading %s: the server answered %s", f.Name, resp.Status)
	}
	if f.Size > 0 && resp.ContentLength > f.Size {
		return fmt.Errorf("downloading %s: it is %d bytes, not %d", f.Name, resp.ContentLength, f.Size)
	}
	out, err := os.OpenFile(to, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()
	h := sha256.New()
	var done int64
	buf := make([]byte, 256<<10)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			done += int64(n)
			if f.Size > 0 && done > f.Size {
				return fmt.Errorf("downloading %s: it is larger than %d bytes", f.Name, f.Size)
			}
			h.Write(buf[:n])
			if _, err := out.Write(buf[:n]); err != nil {
				return err
			}
			if progress != nil {
				progress(done)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return fmt.Errorf("downloading %s broke off: %w", f.Name, rerr)
		}
	}
	if got := hex.EncodeToString(h.Sum(nil)); !strings.EqualFold(got, f.SHA256) {
		return fmt.Errorf("%s: %w (the download is damaged or changed upstream)", f.Name, ErrChecksum)
	}
	return out.Close()
}

// extractTarGz unpacks a .tar.gz into dir, which must be new or empty. Only folders, regular
// files and links to a file name in the same folder are taken; a path that leaves dir, a path
// through a link, a hard link or a device fails the whole archive.
func extractTarGz(archive, dir string) error {
	if des, err := os.ReadDir(dir); err == nil && len(des) > 0 {
		return fmt.Errorf("unpacking into %s: the folder is not empty", dir)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("the archive is not a .tar.gz: %w", err)
	}
	tr := tar.NewReader(gz)
	links := map[string]bool{}
	var total int64
	for n := 0; ; n++ {
		h, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return fmt.Errorf("the archive is damaged: %w", err)
		}
		if n >= maxEntries {
			return errors.New("the archive has too many files")
		}
		name, err := safeName(h.Name)
		if err != nil {
			return err
		}
		if name == "." {
			continue
		}
		// nothing is written through a link
		for p := filepath.Dir(name); p != "."; p = filepath.Dir(p) {
			if links[p] {
				return fmt.Errorf("unexpected path through a link in the archive: %q", h.Name)
			}
		}
		target := filepath.Join(dir, name)
		switch h.Typeflag {
		case tar.TypeDir:
			if links[name] {
				return fmt.Errorf("unexpected path through a link in the archive: %q", h.Name)
			}
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			total += h.Size
			if h.Size < 0 || total > maxUnpacked {
				return errors.New("the archive unpacks to too much")
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			perm := os.FileMode(0o644)
			if h.Mode&0o111 != 0 {
				perm = 0o755
			}
			if err := writeEntry(tr, target, perm, h.Size); err != nil {
				return err
			}
		case tar.TypeSymlink:
			// piper's libraries: libfoo.so -> libfoo.so.1, beside each other
			t := h.Linkname
			if t == "" || t == "." || t == ".." || strings.ContainsAny(t, `/\`) || strings.ContainsRune(t, 0) {
				return fmt.Errorf("unexpected link in the archive: %q -> %q", h.Name, h.Linkname)
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			if err := os.Symlink(t, target); err != nil {
				return err
			}
			links[name] = true
		case tar.TypeXGlobalHeader:
			// pax comments (GitHub's source tarballs carry the commit)
		default:
			return fmt.Errorf("unexpected kind of file in the archive: %q", h.Name)
		}
	}
}

// safeName is an archive path, cleaned, that stays inside the folder it is unpacked into.
func safeName(raw string) (string, error) {
	if strings.ContainsRune(raw, 0) || strings.Contains(raw, `\`) {
		return "", fmt.Errorf("unexpected file name in the archive: %q", raw)
	}
	name := filepath.Clean(filepath.FromSlash(raw))
	if filepath.IsAbs(name) || name == ".." || strings.HasPrefix(name, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("unexpected path in the archive: %q", raw)
	}
	return name, nil
}

func writeEntry(r io.Reader, target string, perm os.FileMode, size int64) error {
	// O_EXCL: never over a file or a link already there
	out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
	if err != nil {
		return fmt.Errorf("unpacking: %w", err)
	}
	if _, err := io.Copy(out, io.LimitReader(r, size)); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// dirSize is the bytes of the regular files under dir.
func dirSize(dir string) int64 {
	var n int64
	_ = filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			if fi, err := d.Info(); err == nil {
				n += fi.Size()
			}
		}
		return nil
	})
	return n
}
