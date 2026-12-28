package summary

import (
	"capacitylab.dev/engine/internal/histogram"
	"capacitylab.dev/engine/internal/media"
)

// VoiceSummary — блок `voice` шага, ступени и прогона (voice-agents): ходы, исходы, turn_ms и agent_speech_ms.
type VoiceSummary struct {
	Turns         int64            `json:"turns"`
	Completed     int64            `json:"completed"`
	NoAudio       int64            `json:"no_audio"`
	Timeout       int64            `json:"timeout"`
	TurnMs        Triple           `json:"turn_ms"`
	TurnHist      *Hist            `json:"turn_hist,omitempty"`
	AgentSpeechMs Triple           `json:"agent_speech_ms"`
	Failed        map[string]int64 `json:"failed,omitempty"`
}

type voiceStat struct {
	turns, completed, noAudio, timeout int64
	turnsHist, speech                  histogram.Histogram
	failed                             map[string]int64
}

func (s *voiceStat) add(r *media.VoiceResult) {
	if r == nil {
		return
	}
	s.turns += int64(r.Turns)
	s.completed += int64(r.Completed)
	s.noAudio += int64(r.NoAudio)
	s.timeout += int64(r.Timeout)
	for _, ms := range r.TurnMs {
		s.turnsHist.Record(ms * 1000)
	}
	for _, ms := range r.SpeechMs {
		s.speech.Record(ms * 1000)
	}
	if r.Fail != "" {
		if s.failed == nil {
			s.failed = map[string]int64{}
		}
		s.failed[r.Fail]++
	}
}

func (s *voiceStat) build(scale int) *VoiceSummary {
	if s.turns == 0 && s.completed == 0 && s.noAudio == 0 && s.timeout == 0 && len(s.failed) == 0 {
		return nil
	}
	return &VoiceSummary{
		Turns: s.turns, Completed: s.completed, NoAudio: s.noAudio, Timeout: s.timeout,
		TurnMs: triple(&s.turnsHist), TurnHist: encode(&s.turnsHist, scale),
		AgentSpeechMs: triple(&s.speech), Failed: s.failed,
	}
}

type voiceExtra struct {
	run        voiceStat
	stages     []voiceStat
	steps      []voiceStat
	stepStages [][]voiceStat
}

func (x *extra) voiceInit(cfg *Config) {
	x.voice.stages = make([]voiceStat, len(cfg.Stages))
	x.voice.steps = make([]voiceStat, len(cfg.Steps))
	x.voice.stepStages = make([][]voiceStat, len(cfg.Steps))
	for i := range x.voice.stepStages {
		x.voice.stepStages[i] = make([]voiceStat, len(cfg.Stages))
	}
}

func (x *extra) voiceRecord(r *Request) {
	if r.Voice == nil || r.Step < 0 || r.Stage < 0 || r.Step >= len(x.voice.steps) || r.Stage >= len(x.voice.stages) {
		return
	}
	x.voice.run.add(r.Voice)
	x.voice.stages[r.Stage].add(r.Voice)
	x.voice.steps[r.Step].add(r.Voice)
	x.voice.stepStages[r.Step][r.Stage].add(r.Voice)
}

func (c *Collector) buildVoice(s *Summary, sc Scales) {
	x := &c.x.voice
	s.Voice = x.run.build(sc.Run)
	for i := range s.Operations {
		if i < len(x.steps) {
			s.Operations[i].Voice = x.steps[i].build(sc.Run)
		}
	}
	for i := range s.Stages {
		if i < len(x.stages) {
			s.Stages[i].Voice = x.stages[i].build(sc.Stage)
		}
		for j := range s.Stages[i].Steps {
			op := s.Stages[i].Steps[j].Operation
			for k := range c.cfg.Steps {
				if c.cfg.Steps[k].Name == op && k < len(x.stepStages) && i < len(x.stepStages[k]) {
					s.Stages[i].Steps[j].Voice = x.stepStages[k][i].build(sc.StepStage)
					break
				}
			}
		}
	}
}
