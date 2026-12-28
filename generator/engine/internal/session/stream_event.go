package session

import (
	"cmp"
	"regexp"
	"strings"

	"capacitylab.dev/engine/internal/jsonv"
)

// streamEvent — что принесло одно событие LLM-потока. Провайдеров различает только parseStreamEvent: по его итогу и
// считают события (first_event, токены), и собирают нормализованный итог (streamFinal).
type streamEvent struct {
	kind      string // text — есть вывод, meta — служебное, error, done
	provider  bool   // формат провайдера узнан
	generic   bool   // формат не узнан: выводом считается само событие
	text      string
	reasoning string
	tools     []toolPart
	input     int64 // токены; -1 — событие их не называет
	output    int64
	finish    string
}

// toolPart — кусок вызова инструмента.
type toolPart struct {
	key, id, name, args string
	numbered            bool // своего ключа у вызова нет: к key дописывается номер
	replace             bool // args — целиком, а не продолжение
}

// knownMetaTypes — типы событий Anthropic Messages, OpenAI Responses и Vercel AI SDK без вывода (только SSE).
var knownMetaTypes = regexp.MustCompile(`^(message_(start|delta|stop)|content_block_(start|stop)|ping|response\..+|start|finish|start-step|finish-step|(text|reasoning|tool-input)-(start|end)|tool-input-available|tool-output-(available|error)|source-(url|document)|file|abort|message-metadata|data-.+)$`)

var (
	inputTokenPaths = [][]string{{"usage", "prompt_tokens"}, {"usage", "input_tokens"}, {"usageMetadata", "promptTokenCount"},
		{"response", "usage", "input_tokens"}, {"message", "usage", "input_tokens"}}
	outputTokenPaths = [][]string{{"usage", "completion_tokens"}, {"usage", "output_tokens"},
		{"usageMetadata", "candidatesTokenCount"}, {"response", "usage", "output_tokens"}, {"message", "usage", "output_tokens"}}
)

// parseStreamEvent разбирает событие; data — его данные без пробелов по краям, obj — они же, если это объект JSON.
func parseStreamEvent(format, event, data string, obj *jsonv.Object) streamEvent {
	ev := streamEvent{kind: "meta", input: -1, output: -1}
	if format == "sse" {
		switch {
		case event == "error":
			ev.kind = "error"
			return ev
		case data == "" || event == "ping":
			return ev
		case data == "[DONE]":
			ev.kind = "done"
			return ev
		case obj == nil:
			ev.kind, ev.generic = "text", true
			return ev
		}
	}
	if obj == nil {
		ev.kind = "error"
		return ev
	}
	typ, hasType := get(obj, "type").(string)
	if isStreamError(obj, typ) {
		ev.kind = "error"
		return ev
	}
	ev.input, ev.output = tokensOf(obj, inputTokenPaths), tokensOf(obj, outputTokenPaths)
	ev.finish = firstString(get(obj, "done_reason"), get(obj, "stop_reason"), get(obj, "delta", "stop_reason"))

	ev.provider = true
	if choices, ok := get(obj, "choices").([]any); ok {
		ev.openAIChat(choices)
		return ev
	}
	if candidates, ok := get(obj, "candidates").([]any); ok {
		ev.gemini(candidates)
		return ev
	}
	if format == "ndjson" && ev.ollama(obj) {
		return ev
	}
	switch {
	case strings.HasPrefix(typ, "content_block_") || strings.HasPrefix(typ, "message_") && knownMetaTypes.MatchString(typ):
		ev.anthropic(typ, obj)
	case strings.HasPrefix(typ, "response."):
		ev.openAIResponses(typ, obj)
	case ev.vercel(typ, obj):
	case hasType && knownMetaTypes.MatchString(typ):
		ev.provider = false
	default:
		ev.provider, ev.generic, ev.kind = false, true, "text"
	}
	if format == "ndjson" { // служебные типы — соглашение SSE: в NDJSON каждая строка — вывод
		ev.kind = "text"
	}
	return ev
}

// addText, addReasoning и addTool — вывод события; пустая строка выводом не считается.
func (ev *streamEvent) addText(v any) {
	if s, _ := v.(string); s != "" {
		ev.text, ev.kind = ev.text+s, "text"
	}
}

func (ev *streamEvent) addReasoning(v any) {
	if s, _ := v.(string); s != "" {
		ev.reasoning, ev.kind = ev.reasoning+s, "text"
	}
}

func (ev *streamEvent) addTool(part toolPart) { ev.tools = append(ev.tools, part) }

// openAIChat — OpenAI Chat Completions: choices[].delta, у старых completions — choices[].text.
func (ev *streamEvent) openAIChat(choices []any) {
	for _, c := range choices {
		delta := get(c, "delta")
		ev.addText(get(delta, "content"))
		ev.addText(get(c, "text"))
		ev.addReasoning(get(delta, "reasoning_content"))
		ev.addReasoning(get(delta, "reasoning"))
		calls, _ := get(delta, "tool_calls").([]any)
		for _, call := range calls {
			ev.kind = "text"
			part := toolPart{
				key:  "oa:" + scalarKey(get(call, "index")),
				id:   firstString(get(call, "id")),
				name: firstString(get(call, "function", "name")),
				args: firstString(get(call, "function", "arguments")),
			}
			if part.id != "" || part.name != "" || part.args != "" {
				ev.addTool(part)
			}
		}
		ev.finish = cmp.Or(firstString(get(c, "finish_reason")), ev.finish)
	}
}

// gemini — candidates[].content.parts[].
func (ev *streamEvent) gemini(candidates []any) {
	for _, c := range candidates {
		parts, _ := get(c, "content", "parts").([]any)
		for _, part := range parts {
			if thought, _ := get(part, "thought").(bool); thought {
				ev.addReasoning(get(part, "text"))
			} else {
				ev.addText(get(part, "text"))
			}
			if call, ok := get(part, "functionCall").(*jsonv.Object); ok {
				ev.kind = "text"
				ev.addTool(toolPart{key: "gem:", numbered: true, name: firstString(get(call, "name")), args: jsonArgs(get(call, "args")), replace: true})
			}
		}
		ev.finish = cmp.Or(firstString(get(c, "finishReason")), ev.finish)
	}
}

// ollama — нативный NDJSON (/api/chat, /api/generate): message или response, в каждой строке булево done.
func (ev *streamEvent) ollama(obj *jsonv.Object) bool {
	if !has(obj, "message") && !has(obj, "response") && !has(obj, "done") {
		return false
	}
	ev.addText(get(obj, "message", "content"))
	ev.addText(get(obj, "response"))
	ev.addReasoning(get(obj, "message", "thinking"))
	calls, _ := get(obj, "message", "tool_calls").([]any)
	for _, call := range calls {
		ev.kind = "text"
		args, ok := get(call, "function", "arguments").(string)
		if !ok {
			args = jsonArgs(get(call, "function", "arguments"))
		}
		ev.addTool(toolPart{key: "oll:", numbered: true, name: firstString(get(call, "function", "name")), args: args, replace: true})
	}
	if v, ok := get(obj, "prompt_eval_count").(float64); ok && v >= 0 {
		ev.input = int64(v)
	}
	if v, ok := get(obj, "eval_count").(float64); ok && v >= 0 {
		ev.output = int64(v)
	}
	if _, isBool := get(obj, "done").(bool); !isBool || !has(obj, "message") && !has(obj, "response") {
		ev.kind = "text" // похожий, но свой формат: служебных строк в нём не различить
	}
	return true
}

// anthropic — Anthropic Messages.
func (ev *streamEvent) anthropic(typ string, obj *jsonv.Object) {
	key := "anth:" + scalarKey(get(obj, "index"))
	switch typ {
	case "content_block_start":
		if block := get(obj, "content_block"); get(block, "type") == "tool_use" {
			ev.addTool(toolPart{key: key, id: firstString(get(block, "id")), name: firstString(get(block, "name"))})
		}
	case "content_block_delta":
		delta := get(obj, "delta")
		ev.addText(get(delta, "text"))
		ev.addReasoning(get(delta, "thinking"))
		if args := firstString(get(delta, "partial_json")); args != "" {
			ev.kind = "text"
			ev.addTool(toolPart{key: key, args: args})
		}
	}
}

// openAIResponses — OpenAI Responses.
func (ev *streamEvent) openAIResponses(typ string, obj *jsonv.Object) {
	delta := firstString(get(obj, "delta"))
	if strings.HasSuffix(typ, ".delta") && delta != "" {
		ev.kind = "text" // и у вывода, которого нет в итоге: refusal, audio
	}
	switch {
	case typ == "response.output_text.delta":
		ev.addText(delta)
	case strings.Contains(typ, "reasoning") && strings.HasSuffix(typ, ".delta"):
		ev.addReasoning(delta)
	case typ == "response.output_item.added":
		if item := get(obj, "item"); get(item, "type") == "function_call" {
			id := firstString(get(item, "id"), get(item, "call_id"))
			ev.addTool(toolPart{key: responsesKey(id, obj), id: id, name: firstString(get(item, "name"))})
		}
	case typ == "response.function_call_arguments.delta" && delta != "":
		id := firstString(get(obj, "item_id"), get(obj, "call_id"))
		ev.addTool(toolPart{key: responsesKey(id, obj), id: id, args: delta})
	case typ == "response.function_call_arguments.done":
		if args := firstString(get(obj, "arguments")); args != "" {
			id := firstString(get(obj, "item_id"), get(obj, "call_id"))
			ev.addTool(toolPart{key: responsesKey(id, obj), id: id, args: args, replace: true})
		}
	case typ == "response.completed" || typ == "response.incomplete":
		ev.finish = cmp.Or(firstString(get(obj, "response", "status")), ev.finish)
	}
}

// responsesKey — вызов по его id, а без id — по output_index.
func responsesKey(id string, obj *jsonv.Object) string {
	if id == "" {
		return "resp:" + scalarKey(get(obj, "output_index"))
	}
	return "resp:" + id
}

// vercel — Vercel AI SDK: UI stream и прежний data stream с textDelta; false — тип не его или без вывода.
func (ev *streamEvent) vercel(typ string, obj *jsonv.Object) bool {
	id := firstString(get(obj, "toolCallId"), get(obj, "id"))
	name := firstString(get(obj, "toolName"), get(obj, "name"))
	switch typ {
	case "text-delta":
		ev.addText(firstString(get(obj, "delta"), get(obj, "textDelta")))
	case "reasoning-delta":
		ev.addReasoning(firstString(get(obj, "delta"), get(obj, "textDelta")))
	case "tool-input-start":
		ev.addTool(toolPart{key: "ver:" + id, id: id, name: name})
	case "tool-input-delta":
		if args := firstString(get(obj, "inputTextDelta"), get(obj, "delta")); args != "" {
			ev.kind = "text"
			ev.addTool(toolPart{key: "ver:" + id, id: id, args: args})
		}
	case "tool-input-available":
		ev.addTool(toolPart{key: "ver:" + id, id: id, name: name, args: jsonArgs(get(obj, "input")), replace: true})
	default:
		return false
	}
	return true
}

func jsonArgs(v any) string {
	if v == nil || jsonv.IsUndefined(v) {
		return ""
	}
	return jsonv.MustStringify(v)
}

// get — o[path...] или nil.
func get(v any, path ...string) any {
	for _, k := range path {
		o, ok := v.(*jsonv.Object)
		if !ok {
			return nil
		}
		v, _ = o.Get(k)
	}
	return v
}

func nonEmpty(v any) bool { s, ok := v.(string); return ok && s != "" }

func tokensOf(o *jsonv.Object, paths [][]string) int64 {
	for _, path := range paths {
		if f, ok := get(o, path...).(float64); ok && f >= 0 {
			return int64(f)
		}
	}
	return -1
}

func isStreamError(o *jsonv.Object, typ string) bool {
	e, has := o.Get("error")
	_, choices := o.Get("choices")
	if has && !choices {
		if _, isObj := e.(*jsonv.Object); isObj || nonEmpty(e) {
			return true
		}
		if _, isArr := e.([]any); isArr {
			return true
		}
	}
	return typ == "error" || typ == "response.failed"
}
