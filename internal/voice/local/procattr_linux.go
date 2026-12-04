package local

import "syscall"

// childAttr makes a child die with the hub; group puts it in a process group of its own.
func childAttr(group bool) *syscall.SysProcAttr {
	return &syscall.SysProcAttr{Setpgid: group, Pdeathsig: syscall.SIGKILL}
}
