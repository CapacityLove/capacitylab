package runner

import (
	"errors"
	"fmt"
	"net/netip"
	"testing"

	"capacitylab.dev/engine/internal/httpc"
	"capacitylab.dev/engine/internal/stop"
)

// Запрещённый частный адрес останавливает прогон вместе с чужим сертификатом.
func TestClassifyForbiddenAddressCountsAsCertificate(t *testing.T) {
	err := fmt.Errorf("dial: %w", &httpc.ForbiddenAddressError{IP: netip.MustParseAddr("10.0.0.1")})
	if got := classify(err); got != stop.CertError {
		t.Fatalf("classify(forbidden) = %v, want CertError", got)
	}
	if got := classify(errors.New("connection refused")); got != stop.NoAnswer {
		t.Fatalf("classify(refused) = %v, want NoAnswer", got)
	}
}
