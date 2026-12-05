package nextcode

import (
	"fmt"
	"testing"
)

// A hub sub-agent still at work when the main turn ends is not stopped: the hub says when it ends.
func TestTurnEndLeavesSubAgentsRunning(t *testing.T) {
	r := newRig(t, t.TempDir(), 0)
	card := Item{ID: SubAgentPrefix + "abc", Kind: KindTool, Tool: &Tool{Name: "Agent", Status: ToolRunning}}
	work := Item{ID: card.ID + "/toolu_1", Parent: card.ID, Kind: KindTool, Tool: &Tool{Name: "Read", Status: ToolRunning}}
	r.d.PutItem(card)
	r.d.PutItem(work)
	if err := r.d.Send("hello"); err != nil {
		t.Fatal(err)
	}
	r.turnEnded()
	items, _ := r.d.Items("", 50)
	for _, it := range items {
		if (it.ID == card.ID || it.ID == work.ID) && it.Tool.Status != ToolRunning {
			t.Fatalf("%s is %s after the main turn", it.ID, it.Tool.Status)
		}
	}
}

// A view's snapshot (and a page of older items) never starts inside a sub-agent's work: it goes
// back to the card and the call that hold it, so that work is not shown in the main conversation.
func TestWindowStartsAtTheCard(t *testing.T) {
	r := newRigWith(t, t.TempDir(), 0, rigOpts{memory: true})
	for i := range 50 {
		r.d.PutItem(Item{ID: fmt.Sprintf("old%d", i), Kind: KindText, Text: "x"})
	}
	call := Item{ID: "toolu_agent", Kind: KindTool, Tool: &Tool{Name: "mcp__nextboard__agent", Status: ToolRunning}}
	card := Item{ID: SubAgentPrefix + "a", Parent: call.ID, Kind: KindTool, Tool: &Tool{Name: "Agent", Status: ToolRunning}}
	r.d.PutItem(call)
	r.d.PutItem(card)
	for i := range SnapshotItems + 20 {
		r.d.PutItem(Item{ID: fmt.Sprintf("%s/t%d", card.ID, i), Parent: card.ID, Kind: KindText, Text: "work"})
	}
	snap, sub := r.d.Subscribe()
	defer r.d.Unsubscribe(sub)
	if len(snap.Items) == 0 || snap.Items[0].ID != call.ID || snap.Items[1].ID != card.ID || !snap.More {
		t.Fatalf("snapshot starts at %s (%d items, more %v)", snap.Items[0].ID, len(snap.Items), snap.More)
	}
	items, more := r.d.Items("", 10)
	if items[0].ID != call.ID || !more {
		t.Fatalf("page starts at %s", items[0].ID)
	}
	// older than the call: a plain page
	items, _ = r.d.Items(call.ID, 10)
	if len(items) != 10 || items[9].ID != "old49" {
		t.Fatalf("older page %d items, last %s", len(items), items[len(items)-1].ID)
	}
}
