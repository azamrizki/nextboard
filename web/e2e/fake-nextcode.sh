#!/bin/sh
# Stands in for Claude Code headless under a NextCode console in the browser tests
# (docs/API-agents.md §30): stream-json in and out, permission requests and questions on the same
# pipe, in the shapes of Claude Code 2.1.329. Never calls anything.
#   "run tests"  asks to run `npm test`, then reports the result
#   "ask"        asks a multiple-choice question, then says the answer
#   "plan"       gives a plan to approve; sent back, it gives a second one (v2)
#   "subagents"  runs a Task (Claude Code's sub-agent) whose Bash takes 4 s, then reports
#   "rich"       writes a Markdown file and reads a picture in its folder, gets a screenshot from
#                a tool, and answers with a shell block, a path, a dev server, a diagram and a picture
#   anything     streams "Done: <text>" in two parts
# Its arguments go to .fake-nextcode-argv.log in its folder, one start per line, and its token to
# .nb-e2e-console (hub.tools).
printf '%s\n' "$*" >> .fake-nextcode-argv.log
# its token and the hub's hook address, for the tests that call the hub's tools as this console
hook=${NB_HOOK_URL:-$(printf '%s' "$*" | sed -n 's/.*"url":"\([^"]*\)\/nb\/mcp\/.*/\1\/nb\/hook/p')}
[ -n "$NB_TOKEN" ] && printf '%s\n%s\n' "$NB_TOKEN" "$hook" > .nb-e2e-console
sid=-; prev=
for a in "$@"; do
  case "$prev" in --session-id|--resume) sid=$a;; esac
  prev=$a
done
field() { printf '%s' "$1" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p"; }
ev() { printf '{"type":"stream_event","event":%s,"parent_tool_use_id":null,"session_id":"%s"}\n' "$1" "$sid"; }
inited=0
n=0
p1='{"plan":"## Rate limiting for login\n\n1. Add a Redis service to `docker-compose.yml` for the counters.\n2. Add `internal/auth/ratelimit.go`: 5 tries a minute per IP.\n3. Call it at the top of `Login`; answer 429 with `Retry-After`.\n\n**Check:** `go test ./internal/auth/...`"}'
p2='{"plan":"## Rate limiting for login (v2)\n\n1. Use the Redis already in `docker-compose.yml` (`REDIS_URL`).\n2. Add `internal/auth/ratelimit.go`: 5 tries a minute per IP, 10 an hour per account.\n3. Call it at the top of `Login`; answer 429 with `Retry-After`.\n4. Add `ratelimit_test.go`: the 6th try is refused, and the lockout ends after a minute.\n5. Note the new limits in `docs/auth.md`.\n\n**Check:** `go test ./internal/auth/...`"}'
plan() { # $1 tool call id, $2 input
  printf '{"type":"assistant","message":{"id":"m_%s","content":[{"type":"tool_use","id":"%s","name":"ExitPlanMode","input":%s}]},"parent_tool_use_id":null}\n' "$1" "$1" "$2"
  printf '{"type":"control_request","request_id":"req_%s","request":{"subtype":"can_use_tool","tool_name":"ExitPlanMode","input":%s,"tool_use_id":"%s"}}\n' "$1" "$2" "$1"
}
approved() { printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"%s","content":"User has approved your plan. You can now start coding."}]},"parent_tool_use_id":null}\n' "$1"; }
while IFS= read -r line; do
  case "$line" in
  *'"subtype":"initialize"'*)
    printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{"commands":[{"name":"review"},{"name":"compact"}]}}}\n' "$(field "$line" request_id)";;
  *'"subtype":"set_permission_mode"'*|*'"subtype":"interrupt"'*)
    printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{}}}\n' "$(field "$line" request_id)";;
  *'"type":"user"'*)
    if [ $inited = 0 ]; then inited=1; printf '{"type":"system","subtype":"init","session_id":"%s","model":"claude-sonnet-5-5","permissionMode":"default"}\n' "$sid"; fi
    n=$((n + 1))
    text=$(field "$line" text)
    msg="msg_$$_$n"
    case "$text" in
    "run tests")
      printf '{"type":"assistant","message":{"id":"%s","content":[{"type":"tool_use","id":"toolu_%s","name":"Bash","input":{"command":"npm test","description":"Run the tests"}}]},"parent_tool_use_id":null}\n' "$msg" "$n"
      printf '{"type":"control_request","request_id":"req_%s","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"npm test","description":"Run the tests"},"tool_use_id":"toolu_%s","permission_suggestions":[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"npm test"}],"behavior":"allow","destination":"localSettings"}]}}\n' "$n" "$n"
      IFS= read -r ans
      case "$ans" in
      *'"behavior":"allow"'*)
        printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_%s","content":"Tests: 3 passed, 3 total"}]},"parent_tool_use_id":null}\n' "$n"
        printf '{"type":"assistant","message":{"id":"%sb","content":[{"type":"text","text":"All **3** tests pass."}]},"parent_tool_use_id":null}\n' "$msg";;
      *)
        printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_%s","content":"%s","is_error":true}]},"parent_tool_use_id":null}\n' "$n" "$(field "$ans" message)"
        printf '{"type":"assistant","message":{"id":"%sb","content":[{"type":"text","text":"Understood, I did not run it."}]},"parent_tool_use_id":null}\n' "$msg";;
      esac;;
    "ask")
      q='{"questions":[{"question":"Which colour?","header":"Colour","multiSelect":false,"options":[{"label":"Red","description":"Warm"},{"label":"Blue","description":"Cool"}]}]}'
      printf '{"type":"assistant","message":{"id":"%s","content":[{"type":"tool_use","id":"toolu_%s","name":"AskUserQuestion","input":%s}]},"parent_tool_use_id":null}\n' "$msg" "$n" "$q"
      printf '{"type":"control_request","request_id":"req_%s","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","input":%s,"tool_use_id":"toolu_%s","requires_user_interaction":true}}\n' "$n" "$q" "$n"
      IFS= read -r ans
      choice=$(printf '%s' "$ans" | sed -n 's/.*"Which colour?":"\([^"]*\)".*/\1/p')
      printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_%s","content":"answered"}]},"parent_tool_use_id":null}\n' "$n"
      printf '{"type":"assistant","message":{"id":"%sb","content":[{"type":"text","text":"You chose %s."}]},"parent_tool_use_id":null}\n' "$msg" "$choice";;
    "subagents")
      printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"id\":\"${msg}a\",\"content\":[{\"type\":\"tool_use\",\"id\":\"toolu_tk$n\",\"name\":\"Task\",\"input\":{\"description\":\"Port select\",\"prompt\":\"Port the select to Svelte\",\"subagent_type\":\"general-purpose\"}}]},\"parent_tool_use_id\":null}"
      printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"id\":\"${msg}b\",\"content\":[{\"type\":\"tool_use\",\"id\":\"toolu_sb$n\",\"name\":\"Bash\",\"input\":{\"command\":\"pnpm vitest run select\"}}]},\"parent_tool_use_id\":\"toolu_tk$n\"}"
      sleep 4
      printf '%s\n' "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"toolu_sb$n\",\"content\":\"Tests: 4 passed\"}]},\"parent_tool_use_id\":\"toolu_tk$n\"}"
      printf '%s\n' "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"toolu_tk$n\",\"content\":\"Select ported, 4 tests pass.\"}]},\"parent_tool_use_id\":null}"
      printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"id\":\"${msg}c\",\"content\":[{\"type\":\"text\",\"text\":\"The sub-agent is done.\"}]},\"parent_tool_use_id\":null}";;
    "rich")
      port=$(cat .fake-port 2>/dev/null || echo 5173)
      mkdir -p docs
      printf '# Deploy\n\nBuild it first.\n\n- one\n- two\n' > docs/DEPLOY.md
      printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' | base64 -d > shot.png
      png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
      printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"id\":\"${msg}w\",\"content\":[{\"type\":\"tool_use\",\"id\":\"toolu_w$n\",\"name\":\"Write\",\"input\":{\"file_path\":\"$PWD/docs/DEPLOY.md\",\"content\":\"# Deploy\\n\\nBuild it first.\\n\\n- one\\n- two\\n\"}}]},\"parent_tool_use_id\":null}"
      printf '%s\n' "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"toolu_w$n\",\"content\":\"File created successfully at: $PWD/docs/DEPLOY.md\"}]},\"parent_tool_use_id\":null}"
      printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"id\":\"${msg}r\",\"content\":[{\"type\":\"tool_use\",\"id\":\"toolu_r$n\",\"name\":\"Read\",\"input\":{\"file_path\":\"$PWD/shot.png\"}}]},\"parent_tool_use_id\":null}"
      printf '%s\n' "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"toolu_r$n\",\"content\":[{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"media_type\":\"image/png\",\"data\":\"$png\"}}]}]},\"parent_tool_use_id\":null}"
      printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"id\":\"${msg}s\",\"content\":[{\"type\":\"tool_use\",\"id\":\"toolu_s$n\",\"name\":\"mcp__playwright__browser_take_screenshot\",\"input\":{\"url\":\"http://localhost:$port/\"}}]},\"parent_tool_use_id\":null}"
      printf '%s\n' "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"toolu_s$n\",\"content\":[{\"type\":\"text\",\"text\":\"Took a screenshot\"},{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"media_type\":\"image/png\",\"data\":\"$png\"}}]}]},\"parent_tool_use_id\":null}"
      printf '%s\n' "{\"type\":\"assistant\",\"message\":{\"id\":\"${msg}t\",\"content\":[{\"type\":\"text\",\"text\":\"Run this:\\n\\n\`\`\`bash\\ncd web\\nbun run build\\n\`\`\`\\n\\nSee \`docs/DEPLOY.md:3\` and http://localhost:$port/ for the app.\\n\\n\`\`\`mermaid\\ngraph LR\\n  A[Request] --> B[429]\\n\`\`\`\\n\\n![shot](shot.png)\"}]},\"parent_tool_use_id\":null}";;
    "plan")
      plan "toolu_p$n" "$p1"
      IFS= read -r ans
      case "$ans" in
      *'"behavior":"allow"'*) approved "toolu_p$n";;
      *)
        printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_p%s","content":"%s","is_error":true}]},"parent_tool_use_id":null}\n' "$n" "$(field "$ans" message)"
        printf '{"type":"assistant","message":{"id":"%sb","content":[{"type":"text","text":"Understood: the Redis in docker-compose, and limits per account too."}]},"parent_tool_use_id":null}\n' "$msg"
        plan "toolu_q$n" "$p2"
        IFS= read -r ans
        approved "toolu_q$n";;
      esac
      printf '{"type":"assistant","message":{"id":"%sc","content":[{"type":"text","text":"Plan approved. Starting with `internal/auth/ratelimit.go`."}]},"parent_tool_use_id":null}\n' "$msg";;
    *)
      ev "{\"type\":\"message_start\",\"message\":{\"id\":\"$msg\"}}"
      ev '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}'
      ev '{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done: "}}'
      sleep 0.3
      ev "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"$text\"}}"
      ev '{"type":"content_block_stop","index":0}'
      printf '{"type":"assistant","message":{"id":"%s","content":[{"type":"text","text":"Done: %s"}]},"parent_tool_use_id":null}\n' "$msg" "$text";;
    esac
    printf '{"type":"result","subtype":"success","is_error":false,"result":"","session_id":"%s","total_cost_usd":0.012}\n' "$sid";;
  esac
done
