package runner

import (
	"context"
	"io"
	"net/http"
	"runtime"
	"testing"
	"time"

	"capacitylab.dev/engine/internal/httpc"
	"capacitylab.dev/engine/internal/workflow"
)

// bigTarget отвечает телом из size нулевых байт, не держа его в памяти.
type bigTarget struct{ size int64 }

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

func (b bigTarget) RoundTrip(req *http.Request) (*http.Response, error) {
	return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(io.LimitReader(zeros{}, b.size)), Request: req}, nil
}

// Тело, которое шагу не нужно, не копится в памяти, но входит в BytesIn; нужное приходит целиком.
func TestUnreadBodyIsNotKept(t *testing.T) {
	const size = 8 << 20
	pool := httpc.NewPool(httpc.Options{NewRoundTripper: func() http.RoundTripper { return bigTarget{size} }})
	lease := pool.Acquire()
	defer lease.Release()
	it := &iteration{r: &runner{bodyLimit: map[string]int64{}}, lease: lease}
	send := func(read bool) (*workflow.Response, uint64) {
		req := &workflow.Request{Operation: "get", Method: http.MethodGet, URL: "https://target.test/", ReadBody: read}
		hr, err := http.NewRequest(req.Method, req.URL, nil)
		if err != nil {
			t.Fatal(err)
		}
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		resp, _, err := it.exchange(context.Background(), req, hr, -1, time.Now())
		runtime.ReadMemStats(&after)
		if err != nil {
			t.Fatal(err)
		}
		return resp, after.TotalAlloc - before.TotalAlloc
	}
	resp, allocated := send(false)
	if resp.Body != nil || resp.BytesIn != size || allocated > size/8 {
		t.Fatalf("unread: body %d, counted %d, allocated %d", len(resp.Body), resp.BytesIn, allocated)
	}
	if resp, _ := send(true); len(resp.Body) != size || resp.BytesIn != size {
		t.Fatalf("read: body %d, counted %d", len(resp.Body), resp.BytesIn)
	}
}
