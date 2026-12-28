package workflow

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"

	"capacitylab.dev/engine/internal/jsonv"
	"capacitylab.dev/engine/internal/media"
)

var voiceTemplateRe = regexp.MustCompile(`\{(\$[^{}]+)\}`)
var voiceStepRefRe = regexp.MustCompile(`^\$steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)(?:#(.*))?$`)

// runVoice разрешает ссылки голосового шага (токен/URL/сигналинг/ICE) и открывает голосовую сессию.
// Токен не попадает ни в ошибки, ни в сводку.
func (r *run) runVoice(ctx context.Context, sr *stepRequest, rv *respView, sc *scope, headers []Header, cookies []Header) media.VoiceResult {
	fail := func(reason string) media.VoiceResult { return media.VoiceResult{Fail: reason} }
	if sr.voice == nil {
		return fail(media.FailConnect)
	}
	doc, docErr := rv.json()
	resolveValue := func(ref string) (string, error) {
		if strings.HasPrefix(ref, "$response.body") {
			if docErr != nil {
				return "", docErr
			}
			val := doc
			if idx := strings.Index(ref, "#"); idx >= 0 {
				ptr := ref[idx+1:]
				v, ok := jsonv.ResolvePointer(doc, ptr)
				if !ok {
					return "", errors.New("voice: response pointer did not resolve")
				}
				val = v
			}
			s, ok := val.(string)
			if !ok {
				return "", errors.New("voice: response value is not a string")
			}
			return s, nil
		}
		if m := voiceStepRefRe.FindStringSubmatch(ref); m != nil {
			slot, ok := sc.l.outputs[[2]string{m[1], m[2]}]
			if !ok || slot >= len(sc.out) {
				return "", errors.New("voice: step output was not found")
			}
			val := sc.out[slot]
			if m[3] != "" {
				v, ok := jsonv.ResolvePointer(val, m[3])
				if !ok {
					return "", errors.New("voice: step output pointer did not resolve")
				}
				val = v
			}
			s, ok := val.(string)
			if !ok {
				return "", errors.New("voice: step output is not a string")
			}
			return s, nil
		}
		return ref, nil
	}
	resolveTemplate := func(text string) (string, error) {
		var firstErr error
		out := voiceTemplateRe.ReplaceAllStringFunc(text, func(whole string) string {
			if firstErr != nil {
				return whole
			}
			inner := whole[1 : len(whole)-1]
			val, err := resolveValue(inner)
			if err != nil {
				firstErr = err
				return whole
			}
			return val
		})
		if firstErr != nil {
			return "", firstErr
		}
		return out, nil
	}
	spec := *sr.voice
	spec.Turns = append([]media.VoiceTurn(nil), sr.voice.Turns...)
	if sr.voice.LiveKit != nil {
		lk := *sr.voice.LiveKit
		token, err := resolveValue(lk.Token)
		if err != nil || token == "" {
			return fail(media.FailToken)
		}
		url, err := resolveValue(lk.URL)
		if err != nil {
			return fail(media.FailConnect)
		}
		if media.CheckURL(url, spec.Host) != "" {
			return fail(media.FailConnect)
		}
		lk.Token, lk.URL = token, url
		spec.LiveKit = &lk
	}
	if sr.voice.SmallWebRTC != nil {
		sw := *sr.voice.SmallWebRTC
		signaling, err := resolveTemplate(sw.Signaling)
		if err != nil || media.CheckVoiceSignaling(signaling, spec.Host) != "" {
			return fail(media.FailConnect)
		}
		sw.Signaling = signaling
		if sw.ICE != nil {
			ice := *sw.ICE
			if ice.Get != "" {
				get, err := resolveTemplate(ice.Get)
				if err != nil {
					return fail(media.FailICE)
				}
				ice.Get = get
			}
			sw.ICE = &ice
		}
		if len(sw.ICEServers) > 0 {
			sw.ICEServers = append([]media.VoiceICEServer(nil), sw.ICEServers...)
		}
		spec.SmallWebRTC = &sw
	}
	h := http.Header{}
	for _, hd := range headers {
		lk := strings.ToLower(hd.Name)
		if lk == "host" || lk == "connection" || lk == "upgrade" || lk == "content-type" || lk == "cookie" || strings.HasPrefix(lk, "sec-websocket-") {
			continue
		}
		h.Add(hd.Name, hd.Value)
	}
	callCookies := make([]*http.Cookie, 0, len(cookies))
	for _, c := range cookies {
		callCookies = append(callCookies, &http.Cookie{Name: c.Name, Value: c.Value})
	}
	call := &media.VoiceCall{Spec: &spec, Headers: h, Cookies: callCookies, Clips: sr.voiceClips}
	if r.it.Voice == nil {
		return fail(media.FailConnect)
	}
	// Звонок длится секунды: параллельные шаги структурной программы идут рядом с ним.
	r.mu.Unlock()
	defer r.mu.Lock()
	return r.it.Voice(ctx, sr.step.StepID, call)
}
