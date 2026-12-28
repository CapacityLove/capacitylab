package workflow

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"capacitylab.dev/engine/internal/plan"
)

var defaultRetryOn = []string{"429", "5xx", "network", "timeout"}

func validRetryToken(token string) bool {
	switch token {
	case "5xx", "network", "timeout":
		return true
	}
	if len(token) != 3 {
		return false
	}
	status, err := strconv.Atoi(token)
	return err == nil && status >= 100 && status <= 599
}

func validateRetryPolicy(retry *plan.ClientRetry) error {
	if retry.MaxAttempts < 2 || retry.MaxAttempts > 10 {
		return fmt.Errorf("plan: client.retry.maxAttempts must be 2..10")
	}
	if retry.On != nil {
		if len(retry.On) < 1 || len(retry.On) > 8 {
			return fmt.Errorf("plan: client.retry.on must have 1..8 conditions")
		}
		seen := map[string]bool{}
		for _, token := range retry.On {
			if !validRetryToken(token) || seen[token] {
				return fmt.Errorf("plan: client.retry.on has invalid or duplicate condition %q", token)
			}
			seen[token] = true
		}
	}
	if retry.Backoff != "" && retry.Backoff != "fixed" && retry.Backoff != "exponential" {
		return fmt.Errorf("plan: client.retry.backoff must be fixed or exponential")
	}
	if retry.Jitter != "" && retry.Jitter != "none" && retry.Jitter != "full" {
		return fmt.Errorf("plan: client.retry.jitter must be none or full")
	}
	if retry.DelayMs < 0 || retry.DelayMs > 10000 {
		return fmt.Errorf("plan: client.retry.delayMs must be 0..10000")
	}
	if retry.MaxDelayMs < 0 || retry.MaxDelayMs > 60000 {
		return fmt.Errorf("plan: client.retry.maxDelayMs must be 0..60000")
	}
	if retry.MaxDelayMs < retry.DelayMs {
		return fmt.Errorf("plan: client.retry.maxDelayMs must be at least delayMs")
	}
	return nil
}

func retryOnOf(retry *plan.ClientRetry) []string {
	if retry == nil {
		return nil
	}
	if len(retry.On) == 0 {
		return defaultRetryOn
	}
	return retry.On
}

func hasRetryCondition(retry *plan.ClientRetry, token string) bool {
	for _, candidate := range retryOnOf(retry) {
		if candidate == token {
			return true
		}
	}
	return false
}

// retryMatches — условие on по фактическому числовому статусу/исходу, а не по строке failureReason.
// network исключает неретраемые CertError/запрещённые адреса.
func retryMatches(retry *plan.ClientRetry, resp *Response) bool {
	if retry == nil || resp == nil {
		return false
	}
	if resp.Status == 0 {
		if resp.TimedOut {
			return hasRetryCondition(retry, "timeout")
		}
		if resp.NonRetryable {
			return false
		}
		return hasRetryCondition(retry, "network")
	}
	if hasRetryCondition(retry, strconv.Itoa(resp.Status)) {
		return true
	}
	return resp.Status >= 500 && resp.Status <= 599 && hasRetryCondition(retry, "5xx")
}

// retryAfterMs — валидный Retry-After текущего ответа: delta-seconds или HTTP-date; false — заголовка нет/он невалиден.
func retryAfterMs(resp *Response, now time.Time) (int64, bool) {
	if resp == nil {
		return 0, false
	}
	for _, h := range resp.Header {
		if !strings.EqualFold(h.Name, "Retry-After") {
			continue
		}
		value := strings.TrimSpace(h.Value)
		if value == "" {
			continue
		}
		if seconds, err := strconv.ParseInt(value, 10, 64); err == nil {
			if seconds < 0 {
				return 0, true
			}
			return seconds * 1000, true
		}
		if at, err := http.ParseTime(value); err == nil {
			ms := at.Sub(now).Milliseconds()
			if ms < 0 {
				ms = 0
			}
			return ms, true
		}
	}
	return 0, false
}

// retryDelay — задержка после неудачной попытки k=attempt: backoff, потолок maxDelay, jitter full [0,d]
// из seeded PRNG, затем Retry-After текущего ответа (только если respectRetryAfter) с потолком maxDelay.
func retryDelay(retry *plan.ClientRetry, attempt int, resp *Response, r *run, stepID string) time.Duration {
	base := retry.DelayMs
	if retry.Backoff != "fixed" {
		for i := 1; i < attempt; i++ {
			if base >= retry.MaxDelayMs {
				base = retry.MaxDelayMs
				break
			}
			base *= 2
		}
	}
	maxDelay := retry.MaxDelayMs
	if maxDelay < 0 {
		maxDelay = 0
	}
	d := min(base, maxDelay)
	if d < 0 {
		d = 0
	}
	if retry.Jitter == "full" {
		d = sampleMs(r.seedParts(stepID, "retry.jitter", attempt), 0, d)
	}
	if retry.RespectsRetryAfter() {
		if after, ok := retryAfterMs(resp, r.now()); ok {
			d = max(d, after)
			d = min(d, maxDelay)
		}
	}
	if d < 0 {
		d = 0
	}
	return time.Duration(d) * time.Millisecond
}
