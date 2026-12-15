#!/usr/bin/env bash
case "$1" in
  setup)
    set -eu
    mkdir -p "$HOME/mastracode-probe"
    cd "$HOME/mastracode-probe"
    node --version
    npm install --prefix "$PWD/bin" --no-audit --no-fund mastracode@0.52.1 opencode-ai@1.19.6 > install.log 2>&1 || { tail -18 install.log; exit 1; }
    ./bin/node_modules/.bin/mastracode --version
    ;;
  zen)
    set -eu
    cd "$HOME/mastracode-probe"
    unset OPENAI_API_KEY OPENAI_BASE_URL OPENCODE_API_KEY OPENROUTER_API_KEY MASTRA_API_KEY ANTHROPIC_API_KEY
    export MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY=1 MASTRACODE_DISABLE_TITLE_GENERATION=1
    for api in legacy console; do
      case "$api" in
        legacy) url=https://opencode.ai/zen/v1 ;;
        console) url=https://opencode.ai/inference/openai/v1 ;;
      esac
      export MASTRA_APP_DATA_DIR="$PWD/zen-$api"
      mkdir -p "$MASTRA_APP_DATA_DIR"
      jq -n --arg url "$url" '{customProviders:[{name:"zen-probe",url:$url,models:["big-pickle","iceman-free"]}]}' > "$MASTRA_APP_DATA_DIR/settings.json"
      for model in big-pickle iceman-free; do
        echo "Zen $api $model, unauthenticated HTTP control"
        jq -nc --arg model "$model" '{model:$model,messages:[{role:"user",content:"Reply exactly PONG"}],max_tokens:24}' |
          curl -sS --max-time 12 "$url/chat/completions" -H 'Content-Type: application/json' --data-binary @- -w '\nHTTP %{http_code}\n' | cut -c 1-400
        echo "Zen $api $model, MastraCode"
        result=0
        log="zen-$api-$model.log"
        timeout 20s ./bin/node_modules/.bin/mastracode --settings "$MASTRA_APP_DATA_DIR/settings.json" --model "mastracode/zen-probe/$model" --prompt 'Reply exactly PONG without punctuation. Do not call tools.' --output human > "$log" 2>&1 || result=$?
        printf 'exit=%s\n' "$result"
        tail -14 "$log" | cut -c 1-400
      done
    done
    echo 'Zen big-pickle, OpenCode native control on the same E2B box'
    export XDG_CONFIG_HOME="$PWD/oc/config" XDG_DATA_HOME="$PWD/oc/data"
    export XDG_CACHE_HOME="$PWD/oc/cache" XDG_STATE_HOME="$PWD/oc/state"
    export OPENCODE_CONFIG_CONTENT='{"small_model":"opencode/big-pickle"}'
    export OPENCODE_DISABLE_AUTOUPDATE=true OPENCODE_DISABLE_EXTERNAL_SKILLS=true
    unset OPENCODE_AUTH_CONTENT OPENCODE_CONFIG OPENCODE_CONFIG_DIR
    result=0
    timeout 25s ./bin/node_modules/.bin/opencode run --model opencode/big-pickle --format json 'Reply exactly PONG' > opencode-control.log 2>&1 || result=$?
    printf 'OpenCode control exit=%s\n' "$result"
    jq -Rr 'fromjson? | if .type == "text" then .part.text elif .type == "error" then .error.data.message else empty end' opencode-control.log |
      sed 's/^/OpenCode control: /' | head -8
    ;;
  openrouter)
    set -eu
    cd "$HOME/mastracode-probe"
    : "${OPENROUTER_API_KEY:?missing OpenRouter credential}"
    export MASTRA_APP_DATA_DIR="$PWD/openrouter" MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY=1 MASTRACODE_DISABLE_TITLE_GENERATION=1
    model=recursive/flint-v1.1:free
    echo 'OpenRouter key budget metadata'
    curl -sS --max-time 12 https://openrouter.ai/api/v1/key -H "Authorization: Bearer $OPENROUTER_API_KEY" |
      jq -c 'if .data then .data | {limit, limit_remaining, limit_reset, usage, is_free_tier} else {error: .error.code} end'
    echo "OpenRouter $model, HTTP control"
    jq -nc --arg model "$model" '{model:$model,messages:[{role:"user",content:"Reply exactly PONG"}],max_tokens:128,provider:{allow_fallbacks:false}}' |
      curl -sS --max-time 20 https://openrouter.ai/api/v1/chat/completions -H "Authorization: Bearer $OPENROUTER_API_KEY" -H 'Content-Type: application/json' --data-binary @- -w '\nHTTP %{http_code}\n' |
      sed -E 's#https://openrouter.ai/workspaces/[^ "]+#<OpenRouter key settings>#g' | cut -c 1-500
    echo "OpenRouter $model, MastraCode"
    result=0
    timeout 35s ./bin/node_modules/.bin/mastracode --model "openrouter/$model" --prompt 'Reply exactly PONG without punctuation. Do not call tools.' --output human > openrouter.log 2>&1 || result=$?
    printf 'exit=%s\n' "$result"
    tail -14 openrouter.log | sed -E 's#https://openrouter.ai/workspaces/[^ "]+#<OpenRouter key settings>#g' | cut -c 1-500
    ;;
  *) exit 2 ;;
esac
