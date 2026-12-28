package workflow

import (
	"regexp"
	"strings"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/session"
)

var streamOutputExprRe = regexp.MustCompile(`^\$stream\.(text|reasoning|tool_calls|usage\.(?:input_tokens|output_tokens)|finish)(?:#(.*))?$`)

func isStreamOutputExpression(text string) bool {
	m := streamOutputExprRe.FindStringSubmatch(text)
	if m == nil {
		return false
	}
	if m[2] == "" {
		return true
	}
	return jsonv.PointerValid(m[2])
}

func streamSelectorValue(st *session.StreamResult, text string) (any, error) {
	if st == nil || st.Final == nil {
		return jsonv.Undefined, nil
	}
	m := streamOutputExprRe.FindStringSubmatch(text)
	if m == nil {
		return jsonv.Undefined, nil
	}
	field, suffix := m[1], m[2]
	var base string
	switch field {
	case "text":
		base = "/text"
	case "reasoning":
		base = "/reasoning"
	case "tool_calls":
		base = "/tool_calls"
	case "usage.input_tokens":
		base = "/usage/input_tokens"
	case "usage.output_tokens":
		base = "/usage/output_tokens"
	case "finish":
		base = "/finish"
	default:
		return jsonv.Undefined, nil
	}
	if suffix != "" && !strings.HasPrefix(suffix, "/") {
		return jsonv.Undefined, nil
	}
	if v, ok := jsonv.ResolvePointer(st.Final, base+suffix); ok {
		return v, nil
	}
	return jsonv.Undefined, nil
}
