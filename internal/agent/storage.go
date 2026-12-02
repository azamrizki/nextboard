package agent

import "strings"

// StorageRule is the part of an agent's system prompt about the files it keeps: the owner's
// convention (docs/API-agents.md §22.1, 2026-12-01). Everything an agent leaves on a machine goes
// in one folder per project, by kind, never in a repository, a web root or /tmp, which every user
// of a server shares: on a server, ~/.nextboard/<project id>/ in the home of the server user it
// works as; on the computer NextBoard runs on, where its commands run, ~/.nextboard-agents/<project
// id>/ (2026-12-02), since there hubData (~/.nextboard by default) is NextBoard's own data folder.
func StorageRule(projectID, hubData string) string {
	if projectID == "" {
		return ""
	}
	srv := "~/.nextboard/" + projectID
	here := "~/.nextboard-agents/" + projectID
	var b strings.Builder
	b.WriteString("Files you keep (the owner's convention for every project; this project's id is " + projectID + "): one folder per project, by kind, never in a repository, a web root, /tmp or a folder of your own making.\n")
	b.WriteString("- Where: on this computer, where your commands run (NextBoard runs here), under " + here + "/. On a server you reach (over ssh or NextBoard's server tools), under " + srv + "/ in the home folder of the server user you work as.\n")
	b.WriteString("- Kinds, in that folder: backups/ (copies taken before you change something: .env, config, permissions, small dumps), secrets/ (credentials you create; files 600, never printed), scripts/ (helper scripts and installers meant to run again), nginx/ (staging copies of nginx config before they go into /etc/nginx), data/ (query results, exports, reports, pictures), tmp/ (scratch files). Make a folder when you first need it, with `install -d -m 700`; every folder there is 700. A file for more than one project goes in the top folder (~/.nextboard-agents/ here, ~/.nextboard/ on a server).\n")
	b.WriteString("- Scratch files go in that folder's tmp/, never in /tmp. Give each one a unique name from mktemp, made under umask 077 in a subshell only: `T=" + here + "/tmp; install -d -m 700 \"$T\"; f=$(umask 077; mktemp -p \"$T\" XXXXXX.sh); trap 'rm -f \"$f\"' EXIT` (on a server, T=" + srv + "/tmp). Never set umask 077 for the whole shell: files the commands after it write, such as a framework's cache, would become unreadable to the web server. Delete the file at the end of the same command, also when it fails (the trap). Move anything worth keeping to backups/, scripts/, data/, secrets/ or nginx/ instead: tmp/ may be emptied at any time, so never rely on an old file there.\n")
	b.WriteString("- Never loosen the permissions of these folders so another user (sudo -u <user>) can read a file: pass it on stdin or as an argument, or through a separate file made for that user and removed right after.\n")
	if hubData = strings.TrimRight(hubData, "/"); hubData != "" {
		b.WriteString("- On this computer, " + hubData + " is NextBoard's own data folder: never create, write or delete anything in it, whatever the convention above says for servers.\n")
	}
	return b.String()
}
