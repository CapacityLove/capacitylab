// Package httpc — HTTP-клиент движка (openspec/changes/archive/2026-12-13-own-generator, раздел «HTTP»): пул транспортов
// на сценарий, режимы connections shared и per-iteration, общий Dialer с кешем DNS и запретом частных
// сетей по каждому IP из ответа DNS, таймауты, лимит тела и разбивка времени через httptrace.
package httpc

import (
	"fmt"
	"net/netip"
)

// AddressPolicy решает, можно ли соединяться с IP. Возвращает ошибку для запрещённого адреса.
// В продакшене — DefaultPolicy; тесты подставляют своё правило, чтобы дойти до 127.0.0.1.
type AddressPolicy func(ip netip.Addr) error

// forbidden4 — частные, loopback, link-local, CGNAT и групповые сети, плюс служебные
// 192.0.0.0/24 (IETF) и 198.18.0.0/15 (стенды замеров).
var forbidden4 = prefixes("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
	"172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/3")

// forbidden6 — частные, link-local, групповые, discard (100::/64) и документационные (2001:db8::/32)
// IPv6, а также Teredo (2001::/32) и локальный NAT64 (64:ff9b:1::/48): в них IPv4 вложен так, что
// надёжно его не извлечь, поэтому они запрещены целиком. :: и ::1 ловит ветка IPv4-compatible.
var forbidden6 = prefixes("fc00::/7", "fe80::/10", "ff00::/8", "100::/64", "2001:db8::/32", "2001::/32",
	"64:ff9b:1::/48")

var (
	nat64     = netip.MustParsePrefix("64:ff9b::/96")
	sixToFour = netip.MustParsePrefix("2002::/16")
	v4compat  = netip.MustParsePrefix("::/96")
)

func prefixes(s ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(s))
	for i, p := range s {
		out[i] = netip.MustParsePrefix(p)
	}
	return out
}

// ForbiddenAddressError — адрес из запрещённой сети.
type ForbiddenAddressError struct{ IP netip.Addr }

func (e *ForbiddenAddressError) Error() string {
	return fmt.Sprintf("address %s is private, loopback or reserved: the generator does not connect to it", e.IP)
}

// DefaultPolicy — правило продакшена: частные, loopback, link-local, CGNAT, групповые и
// зарезервированные адреса запрещены. Адреса IPv6 с вложенным IPv4 (::ffff:, NAT64 64:ff9b::/96,
// 6to4 2002::/16, IPv4-compatible ::/96) проверяются по вложенному IPv4.
func DefaultPolicy(ip netip.Addr) error {
	if !ip.IsValid() {
		return &ForbiddenAddressError{IP: ip}
	}
	v4 := embedded4(ip)
	if !v4.IsValid() {
		for _, p := range forbidden6 {
			if p.Contains(ip) {
				return &ForbiddenAddressError{IP: ip}
			}
		}
		return nil
	}
	for _, p := range forbidden4 {
		if p.Contains(v4) {
			return &ForbiddenAddressError{IP: ip}
		}
	}
	return nil
}

// embedded4 — IPv4 внутри адреса (или сам IPv4); нулевой Addr, если IPv4 не вложен.
func embedded4(ip netip.Addr) netip.Addr {
	switch {
	case ip.Is4():
		return ip
	case ip.Is4In6():
		return ip.Unmap()
	case nat64.Contains(ip), v4compat.Contains(ip):
		b := ip.As16()
		return netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]})
	case sixToFour.Contains(ip):
		b := ip.As16()
		return netip.AddrFrom4([4]byte{b[2], b[3], b[4], b[5]})
	}
	return netip.Addr{}
}
