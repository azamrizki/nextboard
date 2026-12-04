//go:build !linux

package local

import "syscall"

// childAttr: only Linux can tie a child's life to the hub's; the engines run on Linux only.
func childAttr(group bool) *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Setpgid: group}
}
