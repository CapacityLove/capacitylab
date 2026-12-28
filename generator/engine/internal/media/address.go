package media

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"time"

	"capacitylab.dev/engine/internal/httpc"
)

// addresses — правило адресов медиаклиентов: его проходят сигналинг, серверы STUN/TURN и удалённые кандидаты ICE.
type addresses struct {
	policy   func(netip.Addr) error // nil — разрешено всё
	resolver httpc.Resolver         // nil — net.DefaultResolver; подменяют тесты
}

func (a addresses) check(ip netip.Addr) error {
	if a.policy != nil && a.policy(ip.Unmap()) != nil {
		return fmt.Errorf("media: %s is a forbidden address", ip)
	}
	return nil
}

// keepRemote — фильтр удалённых кандидатов ICE: кандидат на запрещённый адрес не попадает в агент ICE.
func (a addresses) keepRemote(ip net.IP) bool {
	addr, ok := netip.AddrFromSlice(ip)
	return ok && a.check(addr) == nil
}

// resolve — адреса хоста; все должны пройти правило, иначе отказ (как у целей прогона).
func (a addresses) resolve(ctx context.Context, host string) ([]netip.Addr, error) {
	var addrs []netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{ip}
	} else {
		r := a.resolver
		if r == nil {
			r = net.DefaultResolver
		}
		if addrs, err = r.LookupNetIP(ctx, "ip", host); err != nil {
			return nil, err
		}
	}
	if len(addrs) == 0 {
		return nil, fmt.Errorf("media: %s has no address", host)
	}
	for _, ip := range addrs {
		if err := a.check(ip); err != nil {
			return nil, err
		}
	}
	return addrs, nil
}

// dial — TCP тем же Dialer, что у целей прогона: перебор всех адресов имени и правило ещё раз у сокета, прямо перед
// connect. Срок соединения — остаток срока ctx.
func (a addresses) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	opts := httpc.Options{Policy: a.check, Resolver: a.resolver}
	if deadline, ok := ctx.Deadline(); ok {
		opts.ConnectTimeout = max(time.Until(deadline), time.Second)
	}
	return httpc.NewPool(opts).SessionDial(ctx, network, addr)
}
