package native

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/azamrizki/nextboard/internal/nextcode/native/tools"
)

func TestMCPToolsOfNextCode(t *testing.T) {
	if got := toolName("my docs", "search.all"); got != "mcp__my_docs__search_all" {
		t.Fatalf("toolName %q", got)
	}
	if got := toolName(strings.Repeat("s", 40), strings.Repeat("t", 40)); len(got) != 64 {
		t.Fatalf("a long name is cut to 64: %d", len(got))
	}
	// a server that cannot start is left out, said on stderr; the agent goes on
	var stderr bytes.Buffer
	list, _, done := connectMCP(context.Background(), `[{"name":"gone","command":"/nonexistent/mcp-server"}]`, nil, &stderr)
	done()
	if len(list) != 0 || !strings.Contains(stderr.String(), "MCP server gone") {
		t.Fatalf("tools %v stderr %q", list, stderr.String())
	}
	if list, _, done := connectMCP(context.Background(), `not json`, nil, &stderr); len(list) != 0 {
		t.Fatal("a bad spec gives no tools")
	} else {
		done()
	}
	// the variable never reaches a command the agent runs
	for _, kv := range toolEnviron([]string{"NB_NEXTCODE_MCP=[]", "NB_MCP_0_X_0=secret", "PATH=/bin"}, "") {
		if !strings.HasPrefix(kv, "PATH=") {
			t.Fatalf("leaked %q", kv)
		}
	}
}

// A tool the hub gives later (sudo_run, once the owner shares a sudo password) is listed again
// before the next turn, without a new session.
func TestMCPToolsListedAgain(t *testing.T) {
	var sudo atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if len(req.ID) == 0 {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		res := map[string]any{}
		switch req.Method {
		case "initialize":
			res = map[string]any{"protocolVersion": "2025-06-18", "capabilities": map[string]any{"tools": map[string]any{}}}
		case "tools/list":
			list := []any{map[string]any{"name": "agent", "inputSchema": map[string]any{"type": "object"}}}
			if sudo.Load() {
				list = append(list, map[string]any{"name": "sudo_run", "inputSchema": map[string]any{"type": "object"}})
			}
			res = map[string]any{"tools": list}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": res})
	}))
	defer srv.Close()
	var stderr bytes.Buffer
	spec, _ := json.Marshal([]map[string]any{{"name": "nextboard", "url": srv.URL}})
	list, again, done := connectMCP(context.Background(), string(spec), nil, &stderr)
	defer done()
	names := func(l []tools.Tool) string {
		var n []string
		for _, x := range l {
			n = append(n, x.Def().Name)
		}
		return strings.Join(n, ",")
	}
	if names(list) != "mcp__nextboard__agent" {
		t.Fatalf("%s %s", names(list), stderr.String())
	}
	sudo.Store(true)
	if got := names(again(context.Background())); got != "mcp__nextboard__agent,mcp__nextboard__sudo_run" {
		t.Fatal(got)
	}

	// the agent offers them from its next turn
	a := &agent{cfg: &config{refreshTools: func(ctx context.Context) []tools.Tool { return again(ctx) }}}
	a.setTools(list)
	before := len(a.defs)
	a.refreshTools(context.Background())
	if len(a.defs) != before+1 || a.tools["mcp__nextboard__sudo_run"] == nil {
		t.Fatalf("defs %d → %d", before, len(a.defs))
	}
}
