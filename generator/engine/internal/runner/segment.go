package runner

import (
	"fmt"
	"math/big"
	"strings"
)

// segment — доля прогона этой части (executionSegment, «0:1/3») внутри последовательности частей
// (executionSegmentSequence, «0,1/3,2/3,1»). Тики делятся по остатку: при общем знаменателе L последовательности
// часть берёт тик k, если k mod L лежит в [from·L, to·L). Части не пересекаются и вместе берут все тики.
type segment struct {
	from, to *big.Rat
	l        int64
	lo, hi   int64
}

// whole — прогон из одной части.
func whole() segment {
	return segment{from: big.NewRat(0, 1), to: big.NewRat(1, 1), l: 1, lo: 0, hi: 1}
}

func parseRat(s string) (*big.Rat, error) {
	r, ok := new(big.Rat).SetString(strings.TrimSpace(s))
	if !ok || r.Sign() < 0 || r.Cmp(big.NewRat(1, 1)) > 0 {
		return nil, fmt.Errorf("plan: bad execution segment value %q", s)
	}
	return r, nil
}

// parseSegment разбирает поля плана; пустой сегмент — весь прогон.
func parseSegment(seg, seq string) (segment, error) {
	if seg == "" {
		return whole(), nil
	}
	a, b, ok := strings.Cut(seg, ":")
	if !ok {
		return segment{}, fmt.Errorf("plan: bad executionSegment %q", seg)
	}
	from, err := parseRat(a)
	if err != nil {
		return segment{}, err
	}
	to, err := parseRat(b)
	if err != nil {
		return segment{}, err
	}
	if from.Cmp(to) >= 0 {
		return segment{}, fmt.Errorf("plan: empty executionSegment %q", seg)
	}
	points := []*big.Rat{from, to}
	if seq != "" {
		for _, p := range strings.Split(seq, ",") {
			r, err := parseRat(p)
			if err != nil {
				return segment{}, err
			}
			points = append(points, r)
		}
	}
	l := big.NewInt(1)
	for _, p := range points {
		d := p.Denom()
		g := new(big.Int).GCD(nil, nil, l, d)
		l.Mul(l, new(big.Int).Div(d, g))
	}
	if !l.IsInt64() || l.Int64() > 1_000_000 {
		return segment{}, fmt.Errorf("plan: execution segment denominator too large")
	}
	L := l.Int64()
	at := func(r *big.Rat) int64 {
		x := new(big.Rat).Mul(r, new(big.Rat).SetInt64(L))
		return x.Num().Int64() / x.Denom().Int64()
	}
	return segment{from: from, to: to, l: L, lo: at(from), hi: at(to)}, nil
}

// partial — часть последовательности, а не целый прогон.
func (s segment) partial() bool { return s.l > 1 || s.lo != 0 || s.hi != s.l }

// owns — берёт ли часть тик k.
func (s segment) owns(k int64) bool {
	r := k % s.l
	return r >= s.lo && r < s.hi
}

// most — сколько своих тиков бывает среди n подряд: часть берёт hi − lo тиков подряд из каждых l.
func (s segment) most(n int64) int64 {
	w := s.hi - s.lo
	return n/s.l*w + min(n%s.l, w)
}

// global — номер по всему прогону для c-го локального номера части (row sequential): часть берёт остатки
// [lo, hi) по модулю l, и c-й её номер — c-й из них по порядку. Части не пересекаются; без частей — c.
func (s segment) global(c int64) int64 {
	w := s.hi - s.lo
	return c/w*s.l + s.lo + c%w
}

// first — часть с началом в нуле: только она исполняет arrivals once.
func (s segment) first() bool { return s.from.Sign() == 0 }
