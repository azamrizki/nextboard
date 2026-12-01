package agent

import "strings"

// StorageRule is the part of an agent's system prompt about the files it keeps on servers: the
// owner's convention (docs/API-agents.md §22.1, 2026-12-01). Everything an agent leaves on a
// server goes under ~/.nextboard/<project id>/<kind>/ in the home of the server user it works as,
// one folder per project so two never share one, and scratch files go in its tmp/, never /tmp,
// which every user of the server shares. hubData is NextBoard's own data folder on This PC,
// which agents must not write in: it is ~/.nextboard there by default.
func StorageRule(projectID, hubData string) string {
	if projectID == "" {
		return ""
	}
	p := "~/.nextboard/" + projectID
	var b strings.Builder
	b.WriteString("Files you keep on a server (the owner's convention for every project): put them under " + p + "/ in the home folder of the server user you work as (this project's id is " + projectID + "), never in a repository, a web root, /tmp or a folder of your own making. By kind: " +
		p + "/backups/ for copies taken before you change something (.env, config, permissions, small dumps); " +
		p + "/secrets/ for credentials you create (files 600, never printed); " +
		p + "/scripts/ for helper scripts and installers meant to run again; " +
		p + "/nginx/ for staging copies of nginx config before they go into /etc/nginx; " +
		p + "/data/ for query results, exports, reports and pictures; " +
		p + "/tmp/ for scratch files. Make a folder when you first need it, with `install -d -m 700`; every folder there is 700. A file for more than one project goes in ~/.nextboard/ itself.\n")
	b.WriteString("Temporary files on a server go in " + p + "/tmp/, never in /tmp. Give each one a unique name from mktemp, made under umask 077 in a subshell only: `T=" + p + "/tmp; install -d -m 700 \"$T\"; f=$(umask 077; mktemp -p \"$T\" XXXXXX.sh); trap 'rm -f \"$f\"' EXIT`. Never set umask 077 for the whole shell: files the commands after it write, such as a framework's cache, would become unreadable to the web server. Delete the file at the end of the same command, also when it fails (the trap). Move anything worth keeping to backups/, scripts/, data/, secrets/ or nginx/ instead: tmp/ may be emptied at any time, so never rely on an old file there. Never loosen the permissions of ~/.nextboard so another user (sudo -u <user>) can read a file: pass it on stdin or as an argument, or through a separate file made for that user and removed right after.\n")
	if hubData = strings.TrimRight(hubData, "/"); hubData != "" {
		b.WriteString("On the computer NextBoard runs on, " + hubData + " is NextBoard's own data folder: never write there, whatever its name.\n")
	}
	return b.String()
}
