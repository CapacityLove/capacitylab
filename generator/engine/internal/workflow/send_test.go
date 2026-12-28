package workflow

import (
	"testing"

	"capacitylab.dev/engine/internal/jsonv"
)

// Кодирование in: querystring должно совпадать с encodeQueryString харнесса (request-values.js).
func TestEncodeQueryStringMatchesTheHarness(t *testing.T) {
	cases := []struct{ in, want string }{
		{"a=1&b=2", "a=1&b=2"},
		{"q=two words", "q=two%20words"},
		{"p=%2f&u=%2F", "p=%2f&u=%2F"},
		{"b=%4", "b=%254"},
		{"c=%", "c=%25"},
		{"c=%zz", "c=%25zz"},
		{"e=😀", "e=%F0%9F%98%80"},
		{"t=x\ty", "t=x%09y"},
		{"r=[1]{2}|\\^`\"<>", "r=%5B1%5D%7B2%7D%7C%5C%5E%60%22%3C%3E"},
		{"s=/x?y:@!$'()*+,;=-._~", "s=/x?y:@!$'()*+,;=-._~"},
		{"ü€", "%C3%BC%E2%82%AC"},
		{"", ""},
	}
	for _, c := range cases {
		if got := encodeQueryString(c.in); got != c.want {
			t.Errorf("encodeQueryString(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

// Одинокий суррогат из JSON движок получает как U+FFFD; харнесс заменяет его так же (wellFormedText).
func TestLoneSurrogateFromJSONEncodesAsReplacementCharacter(t *testing.T) {
	v, err := jsonv.Parse([]byte(`"s=\ud800&p=\udc00z&w=\udbff!"`))
	if err != nil {
		t.Fatal(err)
	}
	s, _ := v.(string)
	if got, want := encodeQueryString(s), "s=%EF%BF%BD&p=%EF%BF%BDz&w=%EF%BF%BD!"; got != want {
		t.Errorf("encodeQueryString = %q, want %q", got, want)
	}
	if got, want := encodeURIComponent(s), "s%3D%EF%BF%BD%26p%3D%EF%BF%BDz%26w%3D%EF%BF%BD!"; got != want {
		t.Errorf("encodeURIComponent = %q, want %q", got, want)
	}
}
