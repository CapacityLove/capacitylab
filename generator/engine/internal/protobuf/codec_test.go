package protobuf

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"testing"

	"capacitylab.dev/engine/internal/jsonv"
)

// tableSchema — описание схемы стенда так, как его кладёт в план компилятор (cli/protobuf-schema.ts).
func tableSchema(t *testing.T) *Schema {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/protobuf/table.v1.codec.json")
	if err != nil {
		t.Fatal(err)
	}
	v, err := jsonv.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	s, err := Parse(v.(*jsonv.Object))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func value(t *testing.T, text string) any {
	t.Helper()
	v, err := jsonv.Parse([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	return v
}

// load-websocket, «A vote is sent as protobuf».
func TestVoteIsSentAsProtobuf(t *testing.T) {
	s := tableSchema(t)
	frame, err := s.Encode(s.Send, value(t, `{"request_id": 7, "vote": {"candidate_seat": 4}}`))
	if err != nil {
		t.Fatal(err)
	}
	back, err := s.Decode(s.Send, frame)
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := jsonv.ResolvePointer(back, "/request_id"); got != "7" && got != float64(7) {
		t.Fatalf("request_id = %v", got)
	}
	if got, _ := jsonv.ResolvePointer(back, "/vote/candidate_seat"); got != float64(4) {
		t.Fatalf("vote.candidate_seat = %v in %s", got, jsonv.MustStringify(back))
	}
	// lowerCamelCase и строка для числа дают те же байты.
	camel, err := s.Encode(s.Send, value(t, `{"requestId": 7, "vote": {"candidateSeat": 4}}`))
	if err != nil || !bytes.Equal(camel, frame) {
		t.Fatalf("lowerCamelCase: %v %x != %x", err, camel, frame)
	}
}

// load-websocket, «A phase change is matched by its enum name»: отсутствующий enum — нулевое значение по имени.
func TestPhaseChangeEnumZero(t *testing.T) {
	s := tableSchema(t)
	frame, err := s.Encode(s.Receive, value(t, `{"phase_change": {"phase": "GAME_PHASE_SPEAKING", "round_number": 2}}`))
	if err != nil {
		t.Fatal(err)
	}
	m, err := s.Decode(s.Receive, frame)
	if err != nil {
		t.Fatal(err)
	}
	for pointer, want := range map[string]any{
		"/phase_change/phase":       "GAME_PHASE_SPEAKING",
		"/phase_change/ballot_step": "BALLOT_STEP_UNSPECIFIED",
	} {
		if got, ok := jsonv.ResolvePointer(m, pointer); !ok || got != want {
			t.Fatalf("%s = %v, want %v", pointer, got, want)
		}
	}
	// Член oneof, который не пришёл, отсутствует: present: false.
	if _, ok := jsonv.ResolvePointer(m, "/game_end"); ok {
		t.Fatal("game_end must be absent")
	}
	if list, _ := jsonv.ResolvePointer(m, "/phase_change/tiebreak_candidates"); list == nil {
		t.Fatal("an absent repeated field decodes as an empty array")
	}
}

func TestEncodeRefusals(t *testing.T) {
	s := tableSchema(t)
	for _, text := range []string{
		`{"vote": {"candidate": 4}}`,                         // неизвестное поле
		`{"vote": {"candidate_seat": "four"}}`,               // не тот тип
		`{"vote": {"candidate_seat": 4}, "skip_speech": {}}`, // два члена oneof
		`{"vote": {"candidate_seat": 1.5}}`,
	} {
		if _, err := s.Encode(s.Send, value(t, text)); err == nil {
			t.Errorf("%s must be refused", text)
		}
	}
	if _, err := s.Decode(s.Receive, []byte{0x0a, 0x05, 0x01}); err == nil {
		t.Error("a truncated frame must not decode")
	}
}

// load-websocket, кадры одной придуманной партии туда и обратно
// (testdata/protobuf/frames.jsonl: {"t", "dir", "b64"}): второе раскодирование равно первому, а повторное
// кодирование даёт те же байты, что первое.
func TestFramesRoundTrip(t *testing.T) {
	s := tableSchema(t)
	f, err := os.Open("../../testdata/protobuf/frames.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 1<<20), 1<<22)
	count := 0
	for scanner.Scan() {
		var line struct {
			Dir, B64 string
		}
		if err := json.Unmarshal(scanner.Bytes(), &line); err != nil {
			t.Fatal(err)
		}
		raw, err := base64.StdEncoding.DecodeString(line.B64)
		if err != nil {
			t.Fatal(err)
		}
		message := s.Receive
		if line.Dir == "out" {
			message = s.Send
		}
		first, err := s.Decode(message, raw)
		if err != nil {
			t.Fatalf("frame %d: %v", count, err)
		}
		encoded, err := s.Encode(message, first)
		if err != nil {
			t.Fatalf("frame %d: encode %s: %v", count, jsonv.MustStringify(first), err)
		}
		second, err := s.Decode(message, encoded)
		if err != nil {
			t.Fatalf("frame %d: %v", count, err)
		}
		if !jsonv.Equal(first, second) {
			t.Fatalf("frame %d: %s != %s", count, jsonv.MustStringify(second), jsonv.MustStringify(first))
		}
		again, err := s.Encode(message, second)
		if err != nil || !bytes.Equal(again, encoded) {
			t.Fatalf("frame %d: the second encoding differs: %v", count, err)
		}
		count++
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	if count < 100 {
		t.Fatalf("the corpus holds %d frames: a whole game is expected", count)
	}
}

// Два вхождения одного поля-сообщения склеиваются: скаляры второго не затирают первое нулями.
func TestSplitMessageFieldMerges(t *testing.T) {
	s := tableSchema(t)
	a, _ := s.Encode(s.Receive, value(t, `{"phase_change":{"phase":"GAME_PHASE_SPEAKING"}}`))
	b, _ := s.Encode(s.Receive, value(t, `{"phase_change":{"round_number":3}}`))
	m, err := s.Decode(s.Receive, append(a, b...))
	if err != nil {
		t.Fatal(err)
	}
	if p, _ := jsonv.ResolvePointer(m, "/phase_change/phase"); p != "GAME_PHASE_SPEAKING" {
		t.Fatalf("phase = %v", p)
	}
	if r, _ := jsonv.ResolvePointer(m, "/phase_change/round_number"); r != float64(3) {
		t.Fatalf("round = %v", r)
	}
}
