package settings

import "testing"

func TestSkillsInheritOnOff(t *testing.T) {
	s := Defaults().Skills
	if !s.On("conventional-commits") || !s.For("claude", "conventional-commits") {
		t.Fatal("a skill with no entry is not on")
	}
	s.Enabled["house-style"] = false
	s.Agents["nextcode"] = map[string]string{"house-style": "on"}
	s.Agents["codex"] = map[string]string{"conventional-commits": "off"}
	cases := []struct {
		kind, name string
		want       bool
	}{
		{"nextcode", "house-style", true},
		{"claude", "house-style", false},
		{"codex", "conventional-commits", false},
		{"commit", "conventional-commits", true},
	}
	for _, c := range cases {
		if got := s.For(c.kind, c.name); got != c.want {
			t.Errorf("For(%s, %s) = %v", c.kind, c.name, got)
		}
	}
	if s.Setting("claude", "house-style") != "" || s.Setting("nextcode", "house-style") != "on" {
		t.Error("Setting")
	}
}

func TestSkillsValidation(t *testing.T) {
	s := open(t, t.TempDir())
	good := `{"skills":{"enabled":{"conventional-commits":false},"agents":{"commit":{"conventional-commits":"on"},"opencode":{"x":"off"}}}}`
	got, err := s.Patch([]byte(good))
	if err != nil {
		t.Fatal(err)
	}
	if got.Skills.For("claude", "conventional-commits") || !got.Skills.For("commit", "conventional-commits") {
		t.Errorf("patched: %+v", got.Skills)
	}
	// null goes back to inherit
	got, err = s.Patch([]byte(`{"skills":{"agents":{"commit":{"conventional-commits":null}}}}`))
	if err != nil || got.Skills.Setting("commit", "conventional-commits") != "" {
		t.Fatalf("inherit again: %v %+v", err, got.Skills)
	}
	for _, bad := range []string{
		`{"skills":{"enabled":{"Bad Name":false}}}`,
		`{"skills":{"agents":{"gemini":{"x":"on"}}}}`,
		`{"skills":{"agents":{"claude":{"x":"maybe"}}}}`,
		`{"skills":{"agents":{"claude":{"-x":"on"}}}}`,
	} {
		if _, err := s.Patch([]byte(bad)); code(err) != "bad_setting" {
			t.Errorf("%s: %v", bad, err)
		}
	}
}
