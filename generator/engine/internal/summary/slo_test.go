package summary

import (
	"strings"
	"testing"
)

// Условие, которое движок не понял бы целиком, — ошибка плана: иначе прогон молча шёл бы без SLO.
func TestParseStopConditions(t *testing.T) {
	for _, tc := range []struct{ name, conditions, want string }{
		{"the former format", `{"label":"SLO","latencyPercentile":95,"latencyMaxMs":800,"errorRatio":0.05}`, "latencyPercentile"},
		{"an unknown metric", `{"label":"SLO","bounds":[{"metric":"ttfb","percentile":95,"maxMs":800}]}`, "ttfb"},
		{"nothing to judge", `{"label":"SLO","bounds":[]}`, "neither"},
		{"no metric", `{"label":"SLO","bounds":[{"percentile":95,"maxMs":800}]}`, "required"},
		{"no threshold", `{"label":"SLO","bounds":[{"metric":"tpot","percentile":95}]}`, "required"},
		{"a field of the former format in a bound", `{"label":"SLO","bounds":[{"metric":"tpot","percentile":95,"maxMs":8,"latencyMaxMs":1}]}`, "latencyMaxMs"},
		{"a metric twice", `{"label":"SLO","bounds":[{"metric":"tpot","percentile":95,"maxMs":8},{"metric":"tpot","percentile":50,"maxMs":4}]}`, "tpot twice"},
		{"bounds", `{"label":"SLO","bounds":[{"metric":"first_event","percentile":95,"maxMs":800}]}`, ""},
		{"errors alone", `{"label":"SLO","bounds":[],"errorRatio":0.05}`, ""},
	} {
		got, err := ParseStopConditions([]byte(`{"windowSeconds":20,"conditions":[` + tc.conditions + `]}`))
		if tc.want == "" && (err != nil || len(got.Conditions) != 1) || tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want)) {
			t.Errorf("%s: %+v, %v", tc.name, got, err)
		}
	}
	for _, raw := range []string{"", "null"} {
		if got, err := ParseStopConditions([]byte(raw)); got != nil || err != nil {
			t.Errorf("%q: %+v, %v", raw, got, err)
		}
	}
}
