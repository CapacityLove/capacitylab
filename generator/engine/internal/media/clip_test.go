package media

import (
	"testing"
	"time"
)

func TestClipsArePreEncodedOpus(t *testing.T) {
	for _, name := range []string{PublishSpeech, PublishTone} {
		f := clipFrames(name)
		if len(f) < 40 {
			t.Fatalf("%s: %d frames", name, len(f))
		}
		for _, p := range f[:5] {
			if len(p) == 0 || len(p) > 400 {
				t.Fatalf("%s: frame of %d bytes", name, len(p))
			}
		}
	}
	if got := clipFrames(PublishSilence); len(got) != 1 {
		t.Fatalf("silence: %v", got)
	}
}

// Камера: VP8 640x360 из IVF образа, ~15 fps, ~500–800 kbit/s, первый кадр ключевой (клип идёт по кругу).
func TestCameraClipIsPreEncodedVP8(t *testing.T) {
	f, every := camera()
	if len(f) < 30 || every != time.Second/15 {
		t.Fatalf("%d frames every %v", len(f), every)
	}
	var total int
	for _, p := range f {
		total += len(p)
	}
	kbps := float64(total) * 8 / (float64(len(f)) * every.Seconds()) / 1000
	if kbps < 500 || kbps > 800 {
		t.Fatalf("%.0f kbit/s", kbps)
	}
	// Ключевой кадр VP8: бит 0 первого байта — 0, затем стартовый код 9d 01 2a и размер 640x360.
	k := f[0]
	if k[0]&1 != 0 || k[3] != 0x9d || k[4] != 0x01 || k[5] != 0x2a || int(k[6])|int(k[7]&0x3f)<<8 != 640 || int(k[8])|int(k[9]&0x3f)<<8 != 360 {
		t.Fatalf("first frame is not a 640x360 key frame: % x", k[:10])
	}
}
