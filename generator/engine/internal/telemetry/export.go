package telemetry

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"sync/atomic"
	"syscall"
	"time"

	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// pendingSeconds — окон метрик, ждущих отправки, не больше этого: приёмник, который молчит до таймаута, не копит
// память; при полной очереди старейшая секунда отброшена и посчитана (`dropped.seconds`).
const pendingSeconds = 10

// errBudget — причина отмены досылки: кончился бюджет конца прогона.
var errBudget = errors.New("the end-of-run budget ran out")

// metricsLoop — свой цикл вместо PeriodicReader: окно снимается каждую секунду, даже пока прошлая отправка висит, и
// встаёт в ограниченную очередь; отправка — одна горутина. PeriodicReader.Shutdown отменял висящую отправку
// последней секунды («context canceled»), а при молчащем приёмнике не снимал окна, пока ждал, и потерянные секунды не
// считались.
type metricsLoop struct {
	e      *Exporter
	reader *sdkmetric.ManualReader
	exp    sdkmetric.Exporter
	status *statusTransport
	queue  chan *metricdata.ResourceMetrics
	stop   chan struct{}
	ticked chan struct{}
	sent   chan struct{}
	// budget отменяется, когда бюджет конца прогона кончился: висящая отправка обрывается, остаток считается.
	budget context.Context
	cut    context.CancelCauseFunc
}

func newMetricsLoop(e *Exporter, reader *sdkmetric.ManualReader, exp sdkmetric.Exporter, status *statusTransport) *metricsLoop {
	l := &metricsLoop{e: e, reader: reader, exp: exp, status: status,
		queue: make(chan *metricdata.ResourceMetrics, pendingSeconds), stop: make(chan struct{}),
		ticked: make(chan struct{}), sent: make(chan struct{})}
	l.budget, l.cut = context.WithCancelCause(context.Background())
	go l.tick(e.cfg.Interval)
	go l.send()
	return l
}

// tick снимает окно раз в интервал и последнее — при остановке, затем закрывает очередь.
func (l *metricsLoop) tick(interval time.Duration) {
	defer close(l.ticked)
	defer close(l.queue)
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-t.C:
			l.collect()
		case <-l.stop:
			l.collect()
			return
		}
	}
}

func (l *metricsLoop) collect() {
	rm := &metricdata.ResourceMetrics{}
	if err := l.reader.Collect(context.Background(), rm); err != nil {
		l.e.lose(0) // сколько точек было в окне, не известно: секунда потеряна
		l.e.fail(fmt.Errorf("otlp: metrics collect: %w", err))
		return
	}
	n := points(rm)
	if n == 0 {
		return // пустую секунду не шлём
	}
	// Очередь полна — отброшено старейшее окно, а не новое: последняя секунда прогона уходит. Кладёт в очередь
	// только эта горутина, так что место после выемки есть.
	for {
		select {
		case l.queue <- rm:
			return
		default:
		}
		select {
		case old := <-l.queue:
			l.e.lose(points(old))
		default:
		}
	}
}

func (l *metricsLoop) send() {
	defer close(l.sent)
	for rm := range l.queue {
		n := points(rm)
		if l.budget.Err() != nil {
			l.e.lose(n)
			continue
		}
		ctx, cancel := context.WithTimeout(l.budget, l.e.timeout)
		err := l.exp.Export(ctx, rm)
		cancel()
		if err != nil {
			l.e.lose(n)
			l.e.exportFailed("metrics", l.budget.Err() != nil, err, l.status.last.Load())
			continue
		}
		l.e.pointsOut.Add(n)
		l.e.secondsOut.Add(1)
	}
}

// drain ждёт отправки очереди до deadline (окно остановки уже в ней); что не ушло — отброшено.
func (l *metricsLoop) drain(deadline time.Time) {
	t := time.NewTimer(time.Until(deadline))
	defer t.Stop()
	select {
	case <-l.sent:
	case <-t.C:
		l.cut(errBudget)
		<-l.sent
		l.e.note("otlp: metrics: "+errBudget.Error()+" before the last points were sent", false)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	_ = l.exp.Shutdown(ctx)
	cancel()
}

// lose — секунда метрик не ушла: её точки и она сама.
func (e *Exporter) lose(points int64) {
	e.pointsLost.Add(points)
	e.secondsLost.Add(1)
}

// statusTransport помнит код последнего ответа приёмника: ошибка SDK у 429/502/503/504 кода не называет. Отправки
// одного сигнала идут по одной (своя горутина метрик, одна горутина BatchSpanProcessor), у каждого сигнала свой.
type statusTransport struct {
	next http.RoundTripper
	last atomic.Int32
}

func (s *statusTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	s.last.Store(0)
	resp, err := s.next.RoundTrip(req)
	if resp != nil {
		s.last.Store(int32(resp.StatusCode))
	}
	return resp, err
}

// exportFailed записывает, почему отправка не удалась: код HTTP, таймаут, отказ соединения, DNS или TLS. Обрыв
// бюджетом конца прогона не заменяет настоящую причину, если она уже есть.
func (e *Exporter) exportFailed(signal string, cut bool, err error, status int32) {
	if cut {
		e.note("otlp: "+signal+": "+errBudget.Error()+" before the last points were sent", false)
		return
	}
	if kind := reason(err, int(status), e.timeout); kind != "" {
		e.note(fmt.Sprintf("otlp: %s: %s: %v", signal, kind, err), true)
		return
	}
	e.note(fmt.Sprintf("otlp: %s: %v", signal, err), true)
}

func reason(err error, status int, timeout time.Duration) string {
	var (
		dns     *net.DNSError
		verify  *tls.CertificateVerificationError
		unknown x509.UnknownAuthorityError
		host    x509.HostnameError
		invalid x509.CertificateInvalidError
		alert   tls.AlertError
		header  tls.RecordHeaderError
		netErr  net.Error
	)
	switch {
	case status > 0 && (status < 200 || status > 299):
		return fmt.Sprintf("HTTP %d %s", status, http.StatusText(status))
	case errors.Is(err, syscall.ECONNREFUSED):
		return "connection refused"
	case errors.Is(err, syscall.ECONNRESET):
		return "connection reset"
	case errors.As(err, &dns):
		return "DNS"
	case errors.As(err, &verify), errors.As(err, &unknown), errors.As(err, &host), errors.As(err, &invalid),
		errors.As(err, &alert), errors.As(err, &header):
		return "TLS"
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &netErr) && netErr.Timeout():
		return fmt.Sprintf("timeout (no answer within %s)", timeout)
	}
	return ""
}
