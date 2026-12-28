// Package protobuf — кодек кадров WebSocket по описанию схемы из плана (codec.protobuf шага), без protoc и
// генерации кода (openspec/changes/websocket-rooms/design.md, «Кодек protobuf»). Раскодирование даёт JSON
// (значения jsonv): имена полей из .proto, enum — имя, 64-битные — десятичной строкой, bytes — base64,
// отсутствующие скаляры и enum вне oneof — нулём, repeated — массивом, сообщения, члены oneof и proto3 optional —
// только если пришли. Кодирование принимает имена из .proto и lowerCamelCase, enum — имя или число,
// 64-битные — число или строку; пишет поля по возрастанию номера и не пишет нулевые скаляры с неявным присутствием.
package protobuf

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"capacitylab.dev/engine/internal/jsonv"
)

// Field — поле сообщения.
type Field struct {
	Name                       string
	Number                     uint64
	Type                       string
	Repeated, Packed, Optional bool
	Message, Enum, Oneof       string
	camel                      string
}

// Message — сообщение: поля в порядке номеров.
type Message struct {
	Fields   []*Field
	byNumber map[uint64]*Field
	byName   map[string]*Field
}

// Schema — сообщения и enum, достижимые из Send и Receive.
type Schema struct {
	Send, Receive string
	Messages      map[string]*Message
	enums         map[string]map[string]int32
	enumNames     map[string]map[int32]string
}

// Parse разбирает codec.protobuf шага плана.
func Parse(o *jsonv.Object) (*Schema, error) {
	if o == nil {
		return nil, errors.New("protobuf: codec is not an object")
	}
	s := &Schema{Messages: map[string]*Message{}, enums: map[string]map[string]int32{}, enumNames: map[string]map[int32]string{}}
	s.Send, s.Receive = str(o, "send"), str(o, "receive")
	if v, _ := o.Get("enums"); v != nil {
		eo, _ := v.(*jsonv.Object)
		if eo == nil {
			return nil, errors.New("protobuf: enums is not an object")
		}
		for _, name := range eo.Keys {
			values, _ := eo.Get(name)
			vo, _ := values.(*jsonv.Object)
			if vo == nil {
				return nil, fmt.Errorf("protobuf: enum %s is not an object", name)
			}
			s.enums[name], s.enumNames[name] = map[string]int32{}, map[int32]string{}
			for _, value := range vo.Keys {
				n, _ := vo.Get(value)
				f, _ := n.(float64)
				s.enums[name][value] = int32(f)
				if _, seen := s.enumNames[name][int32(f)]; !seen {
					s.enumNames[name][int32(f)] = value
				}
			}
		}
	}
	mv, _ := o.Get("messages")
	mo, _ := mv.(*jsonv.Object)
	if mo == nil {
		return nil, errors.New("protobuf: messages is not an object")
	}
	for _, name := range mo.Keys {
		raw, _ := mo.Get(name)
		m, err := parseMessage(name, raw)
		if err != nil {
			return nil, err
		}
		s.Messages[name] = m
	}
	for name, m := range s.Messages {
		for _, f := range m.Fields {
			if f.Type == "message" && s.Messages[f.Message] == nil {
				return nil, fmt.Errorf("protobuf: %s.%s names unknown message %s", name, f.Name, f.Message)
			}
			if f.Type == "enum" && s.enums[f.Enum] == nil {
				return nil, fmt.Errorf("protobuf: %s.%s names unknown enum %s", name, f.Name, f.Enum)
			}
		}
	}
	if s.Messages[s.Send] == nil || s.Messages[s.Receive] == nil {
		return nil, errors.New("protobuf: send or receive is not a described message")
	}
	return s, nil
}

func str(o *jsonv.Object, key string) string {
	v, _ := o.Get(key)
	s, _ := v.(string)
	return s
}

func parseMessage(name string, raw any) (*Message, error) {
	o, _ := raw.(*jsonv.Object)
	if o == nil {
		return nil, fmt.Errorf("protobuf: message %s is not an object", name)
	}
	fv, _ := o.Get("fields")
	list, _ := fv.([]any)
	m := &Message{byNumber: map[uint64]*Field{}, byName: map[string]*Field{}}
	for _, x := range list {
		fo, _ := x.(*jsonv.Object)
		if fo == nil {
			return nil, fmt.Errorf("protobuf: a field of %s is not an object", name)
		}
		n, _ := fo.Get("number")
		num, _ := n.(float64)
		f := &Field{Name: str(fo, "name"), Number: uint64(num), Type: str(fo, "type"), Message: str(fo, "message"),
			Enum: str(fo, "enum"), Oneof: str(fo, "oneof")}
		for key, dst := range map[string]*bool{"repeated": &f.Repeated, "packed": &f.Packed, "optional": &f.Optional} {
			v, _ := fo.Get(key)
			*dst = v == true
		}
		if _, ok := wireOf[f.Type]; !ok || f.Name == "" || f.Number == 0 {
			return nil, fmt.Errorf("protobuf: field %s.%s has type %q or number %d", name, f.Name, f.Type, f.Number)
		}
		f.camel = camel(f.Name)
		m.Fields = append(m.Fields, f)
		m.byNumber[f.Number], m.byName[f.Name], m.byName[f.camel] = f, f, f
	}
	sort.Slice(m.Fields, func(i, j int) bool { return m.Fields[i].Number < m.Fields[j].Number })
	return m, nil
}

// camel — lowerCamelCase имени поля (как в JSON protobuf).
func camel(name string) string {
	var b strings.Builder
	up := false
	for _, r := range name {
		if r == '_' {
			up = true
			continue
		}
		if up && r >= 'a' && r <= 'z' {
			r -= 'a' - 'A'
		}
		up = false
		b.WriteRune(r)
	}
	return b.String()
}

// Типы провода: 0 varint, 1 — 64 бита, 2 — с длиной, 5 — 32 бита.
var wireOf = map[string]int{
	"int32": 0, "int64": 0, "uint32": 0, "uint64": 0, "sint32": 0, "sint64": 0, "bool": 0, "enum": 0,
	"fixed64": 1, "sfixed64": 1, "double": 1, "string": 2, "bytes": 2, "message": 2,
	"fixed32": 5, "sfixed32": 5, "float": 5,
}

var is64 = map[string]bool{"int64": true, "uint64": true, "sint64": true, "fixed64": true, "sfixed64": true}

// Present — пришло ли поле в кадре: только у сообщения, члена oneof и proto3 optional (у прочих — нуль по умолчанию).
func (f *Field) presence() bool { return f.Type == "message" || f.Oneof != "" || f.Optional }

// ---- раскодирование ----

// Decode раскодирует кадр как сообщение name в JSON.
func (s *Schema) Decode(name string, b []byte) (*jsonv.Object, error) {
	return s.decode(s.Messages[name], b, 0)
}

const maxDepth = 64

func (s *Schema) decode(m *Message, b []byte, depth int) (*jsonv.Object, error) {
	if depth > maxDepth {
		return nil, errors.New("protobuf: nested too deep")
	}
	values := map[uint64]any{}
	// Вхождения одиночного поля-сообщения склеиваются по правилу protobuf: байты подряд, раскодирование один раз.
	pieces := map[uint64][]byte{}
	for len(b) > 0 {
		key, n := binary.Uvarint(b)
		if n <= 0 {
			return nil, errors.New("protobuf: bad tag")
		}
		b = b[n:]
		num, wire := key>>3, int(key&7)
		f := m.byNumber[num]
		raw, rest, err := take(b, wire)
		if err != nil {
			return nil, err
		}
		b = rest
		if f == nil {
			continue // неизвестный номер поля пропускается
		}
		if f.Repeated && wire == 2 && wireOf[f.Type] != 2 {
			// упакованные скаляры
			for len(raw) > 0 {
				one, next, err := take(raw, wireOf[f.Type])
				if err != nil {
					return nil, err
				}
				raw = next
				v, err := s.scalar(f, one)
				if err != nil {
					return nil, err
				}
				list, _ := values[num].([]any)
				values[num] = append(list, v)
			}
			continue
		}
		if wire != wireOf[f.Type] {
			return nil, fmt.Errorf("protobuf: field %s has wire type %d", f.Name, wire)
		}
		var v any
		if f.Type == "message" && !f.Repeated {
			pieces[num] = append(pieces[num], raw...)
			v = nil
		} else if f.Type == "message" {
			if v, err = s.decode(s.Messages[f.Message], raw, depth+1); err != nil {
				return nil, err
			}
		} else if v, err = s.scalar(f, raw); err != nil {
			return nil, err
		}
		if f.Repeated {
			list, _ := values[num].([]any)
			values[num] = append(list, v)
			continue
		}
		if f.Oneof != "" {
			for _, other := range m.Fields {
				if other.Oneof == f.Oneof && other != f {
					delete(values, other.Number)
					delete(pieces, other.Number)
				}
			}
		}
		if v != nil {
			values[num] = v
		}
	}
	for num, raw := range pieces {
		f := m.byNumber[num]
		sub, err := s.decode(s.Messages[f.Message], raw, depth+1)
		if err != nil {
			return nil, err
		}
		values[num] = sub
	}
	out := jsonv.NewObject()
	for _, f := range m.Fields {
		v, ok := values[f.Number]
		switch {
		case ok:
			out.Set(f.Name, v)
		case f.Repeated:
			out.Set(f.Name, []any{})
		case !f.presence():
			out.Set(f.Name, s.zero(f))
		}
	}
	return out, nil
}

// take отрезает одно значение типа провода wire: его байты и остаток.
func take(b []byte, wire int) ([]byte, []byte, error) {
	switch wire {
	case 0:
		_, n := binary.Uvarint(b)
		if n <= 0 {
			return nil, nil, errors.New("protobuf: bad varint")
		}
		return b[:n], b[n:], nil
	case 1, 5:
		size := 8
		if wire == 5 {
			size = 4
		}
		if len(b) < size {
			return nil, nil, errors.New("protobuf: truncated fixed value")
		}
		return b[:size], b[size:], nil
	case 2:
		l, n := binary.Uvarint(b)
		if n <= 0 || l > uint64(len(b)-n) {
			return nil, nil, errors.New("protobuf: truncated length")
		}
		return b[n : n+int(l)], b[n+int(l):], nil
	}
	return nil, nil, fmt.Errorf("protobuf: unsupported wire type %d", wire)
}

func (s *Schema) scalar(f *Field, raw []byte) (any, error) {
	switch f.Type {
	case "string":
		if !utf8.Valid(raw) {
			return nil, fmt.Errorf("protobuf: field %s is not UTF-8", f.Name)
		}
		return string(raw), nil
	case "bytes":
		return base64.StdEncoding.EncodeToString(raw), nil
	case "double":
		return float(math.Float64frombits(binary.LittleEndian.Uint64(raw))), nil
	case "float":
		return float(float64(math.Float32frombits(binary.LittleEndian.Uint32(raw)))), nil
	case "fixed64":
		return strconv.FormatUint(binary.LittleEndian.Uint64(raw), 10), nil
	case "sfixed64":
		return strconv.FormatInt(int64(binary.LittleEndian.Uint64(raw)), 10), nil
	case "fixed32":
		return float64(binary.LittleEndian.Uint32(raw)), nil
	case "sfixed32":
		return float64(int32(binary.LittleEndian.Uint32(raw))), nil
	}
	u, _ := binary.Uvarint(raw)
	switch f.Type {
	case "bool":
		return u != 0, nil
	case "int32":
		return float64(int32(u)), nil
	case "uint32":
		return float64(uint32(u)), nil
	case "sint32":
		return float64(int32(uint32(u>>1) ^ -uint32(u&1))), nil
	case "int64":
		return strconv.FormatInt(int64(u), 10), nil
	case "uint64":
		return strconv.FormatUint(u, 10), nil
	case "sint64":
		return strconv.FormatInt(int64(u>>1)^-int64(u&1), 10), nil
	case "enum":
		if name, ok := s.enumNames[f.Enum][int32(u)]; ok {
			return name, nil
		}
		return float64(int32(u)), nil
	}
	return nil, fmt.Errorf("protobuf: field %s has type %s", f.Name, f.Type)
}

// float — число JSON; NaN и бесконечности — строками, как в JSON protobuf.
func float(f float64) any {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	}
	return f
}

func (s *Schema) zero(f *Field) any {
	switch {
	case f.Type == "bool":
		return false
	case f.Type == "string" || f.Type == "bytes":
		return ""
	case is64[f.Type]:
		return "0"
	case f.Type == "enum":
		if name, ok := s.enumNames[f.Enum][0]; ok {
			return name
		}
	}
	return float64(0)
}

// ---- кодирование ----

// Encode кодирует JSON как сообщение name.
func (s *Schema) Encode(name string, v any) ([]byte, error) {
	return s.encode(nil, s.Messages[name], v, 0)
}

func (s *Schema) encode(out []byte, m *Message, v any, depth int) ([]byte, error) {
	if depth > maxDepth {
		return nil, errors.New("protobuf: nested too deep")
	}
	o, ok := v.(*jsonv.Object)
	if !ok {
		return nil, errors.New("protobuf: a message value is not an object")
	}
	set := map[*Field]any{}
	oneofs := map[string]string{}
	for _, key := range o.Keys {
		f := m.byName[key]
		if f == nil {
			return nil, fmt.Errorf("protobuf: unknown field %s", key)
		}
		val, _ := o.Get(key)
		if val == nil {
			continue
		}
		if _, dup := set[f]; dup {
			return nil, fmt.Errorf("protobuf: field %s given twice", f.Name)
		}
		if f.Oneof != "" {
			if other, taken := oneofs[f.Oneof]; taken {
				return nil, fmt.Errorf("protobuf: %s and %s are members of one oneof", other, f.Name)
			}
			oneofs[f.Oneof] = f.Name
		}
		set[f] = val
	}
	var err error
	for _, f := range m.Fields {
		val, ok := set[f]
		if !ok {
			continue
		}
		if f.Repeated {
			list, isList := val.([]any)
			if !isList {
				return nil, fmt.Errorf("protobuf: field %s is repeated: give an array", f.Name)
			}
			if f.Packed && wireOf[f.Type] != 2 && len(list) > 0 {
				var packed []byte
				for _, item := range list {
					if packed, err = s.value(packed, f, item, depth); err != nil {
						return nil, err
					}
				}
				out = binary.AppendUvarint(out, f.Number<<3|2)
				out = binary.AppendUvarint(out, uint64(len(packed)))
				out = append(out, packed...)
				continue
			}
			for _, item := range list {
				out = binary.AppendUvarint(out, f.Number<<3|uint64(wireOf[f.Type]))
				if out, err = s.value(out, f, item, depth); err != nil {
					return nil, err
				}
			}
			continue
		}
		if !f.presence() && s.isZero(f, val) {
			continue // неявное присутствие: нуль не пишется
		}
		out = binary.AppendUvarint(out, f.Number<<3|uint64(wireOf[f.Type]))
		if out, err = s.value(out, f, val, depth); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (s *Schema) isZero(f *Field, v any) bool {
	switch x := v.(type) {
	case bool:
		return !x
	case float64:
		return x == 0
	case string:
		if f.Type == "string" || f.Type == "bytes" {
			return x == ""
		}
		if f.Type == "enum" {
			n, ok := s.enums[f.Enum][x]
			return ok && n == 0
		}
		n, err := strconv.ParseFloat(x, 64)
		return err == nil && n == 0
	}
	return false
}

// value дописывает значение поля без тега (у сообщения и строки — с длиной).
func (s *Schema) value(out []byte, f *Field, v any, depth int) ([]byte, error) {
	bad := func() ([]byte, error) {
		return nil, fmt.Errorf("protobuf: field %s takes %s, not %v", f.Name, f.Type, v)
	}
	switch f.Type {
	case "message":
		sub, err := s.encode(nil, s.Messages[f.Message], v, depth+1)
		if err != nil {
			return nil, err
		}
		out = binary.AppendUvarint(out, uint64(len(sub)))
		return append(out, sub...), nil
	case "string":
		x, ok := v.(string)
		if !ok {
			return bad()
		}
		out = binary.AppendUvarint(out, uint64(len(x)))
		return append(out, x...), nil
	case "bytes":
		x, ok := v.(string)
		raw, err := base64.StdEncoding.DecodeString(x)
		if !ok || err != nil {
			return bad()
		}
		out = binary.AppendUvarint(out, uint64(len(raw)))
		return append(out, raw...), nil
	case "bool":
		x, ok := v.(bool)
		if !ok {
			return bad()
		}
		if x {
			return append(out, 1), nil
		}
		return append(out, 0), nil
	case "double", "float":
		var x float64
		switch t := v.(type) {
		case float64:
			x = t
		case string:
			var err error
			if x, err = strconv.ParseFloat(t, 64); err != nil {
				return bad()
			}
		default:
			return bad()
		}
		if f.Type == "float" {
			return binary.LittleEndian.AppendUint32(out, math.Float32bits(float32(x))), nil
		}
		return binary.LittleEndian.AppendUint64(out, math.Float64bits(x)), nil
	case "enum":
		switch t := v.(type) {
		case string:
			n, ok := s.enums[f.Enum][t]
			if !ok {
				return nil, fmt.Errorf("protobuf: %s is not a value of %s", t, f.Enum)
			}
			return binary.AppendUvarint(out, uint64(int64(n))), nil
		case float64:
			if t != math.Trunc(t) {
				return bad()
			}
			return binary.AppendUvarint(out, uint64(int64(t))), nil
		}
		return bad()
	}
	n, ok := integer(v)
	if !ok {
		return bad()
	}
	switch f.Type {
	case "int32", "int64", "uint32", "uint64":
		return binary.AppendUvarint(out, n), nil
	case "sint32":
		x := int32(n)
		return binary.AppendUvarint(out, uint64(uint32(x<<1^x>>31))), nil
	case "sint64":
		x := int64(n)
		return binary.AppendUvarint(out, uint64(x<<1^x>>63)), nil
	case "fixed32", "sfixed32":
		return binary.LittleEndian.AppendUint32(out, uint32(n)), nil
	case "fixed64", "sfixed64":
		return binary.LittleEndian.AppendUint64(out, n), nil
	}
	return bad()
}

// integer — целое из числа или десятичной строки (64-битные приходят строкой), в дополнительном коде.
func integer(v any) (uint64, bool) {
	switch t := v.(type) {
	case float64:
		if t != math.Trunc(t) || math.Abs(t) > 1<<63 {
			return 0, false
		}
		if t < 0 {
			return uint64(int64(t)), true
		}
		return uint64(t), true
	case string:
		if n, err := strconv.ParseInt(t, 10, 64); err == nil {
			return uint64(n), true
		}
		n, err := strconv.ParseUint(t, 10, 64)
		return n, err == nil
	}
	return 0, false
}
