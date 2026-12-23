package logbuf

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"time"
)

// Entry represents a single structured log line retained in the ring buffer.
type Entry struct {
	Time    int64  `json:"time"`
	Level   string `json:"level"`
	Message string `json:"message"`
}

// Buffer is a thread-safe bounded ring buffer of log entries.
type Buffer struct {
	mu      sync.RWMutex
	entries []Entry
	max     int
	next    int
	full    bool
}

// NewBuffer returns a ring buffer holding up to max entries.
func NewBuffer(max int) *Buffer {
	if max <= 0 {
		max = 250
	}
	return &Buffer{
		entries: make([]Entry, max),
		max:     max,
	}
}

// Add appends an entry to the buffer, overwriting the oldest entry when full.
func (b *Buffer) Add(e Entry) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.entries[b.next] = e
	b.next++
	if b.next >= b.max {
		b.next = 0
		b.full = true
	}
}

// Entries returns a chronological snapshot of buffered log entries.
func (b *Buffer) Entries() []Entry {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if !b.full {
		out := make([]Entry, b.next)
		copy(out, b.entries[:b.next])
		return out
	}
	out := make([]Entry, b.max)
	n := copy(out, b.entries[b.next:])
	copy(out[n:], b.entries[:b.next])
	return out
}

// Handler is an slog.Handler that writes to a Buffer and optionally tees to an io.Writer.
type Handler struct {
	buf    *Buffer
	out    io.Writer
	outMu  *sync.Mutex
	level  slog.Leveler
	attrs  []slog.Attr
	groups []string
}

// NewHandler creates a Handler targeting buf (and optional out writer).
func NewHandler(buf *Buffer, out io.Writer, level slog.Leveler) *Handler {
	if level == nil {
		level = slog.LevelInfo
	}
	return &Handler{
		buf:   buf,
		out:   out,
		outMu: &sync.Mutex{},
		level: level,
	}
}

func (h *Handler) Enabled(_ context.Context, lvl slog.Level) bool {
	return lvl >= h.level.Level()
}

func (h *Handler) Handle(_ context.Context, r slog.Record) error {
	var sb strings.Builder
	sb.WriteString(r.Message)
	writeAttr := func(a slog.Attr) {
		if a.Equal(slog.Attr{}) {
			return
		}
		sb.WriteByte(' ')
		if len(h.groups) > 0 {
			sb.WriteString(strings.Join(h.groups, "."))
			sb.WriteByte('.')
		}
		sb.WriteString(a.Key)
		sb.WriteByte('=')
		sb.WriteString(a.Value.String())
	}
	for _, a := range h.attrs {
		writeAttr(a)
	}
	r.Attrs(func(a slog.Attr) bool {
		writeAttr(a)
		return true
	})

	t := r.Time
	if t.IsZero() {
		t = time.Now()
	}
	entry := Entry{
		Time:    t.UnixMilli(),
		Level:   r.Level.String(),
		Message: sb.String(),
	}
	if h.buf != nil {
		h.buf.Add(entry)
	}
	if h.out != nil {
		h.outMu.Lock()
		_, err := fmt.Fprintf(h.out, "%s %-5s %s\n", t.Format("15:04:05"), entry.Level, entry.Message)
		h.outMu.Unlock()
		return err
	}
	return nil
}

func (h *Handler) WithAttrs(attrs []slog.Attr) slog.Handler {
	next := make([]slog.Attr, len(h.attrs)+len(attrs))
	copy(next, h.attrs)
	copy(next[len(h.attrs):], attrs)
	return &Handler{
		buf:    h.buf,
		out:    h.out,
		outMu:  h.outMu,
		level:  h.level,
		attrs:  next,
		groups: h.groups,
	}
}

func (h *Handler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	next := make([]string, len(h.groups)+1)
	copy(next, h.groups)
	next[len(h.groups)] = name
	return &Handler{
		buf:    h.buf,
		out:    h.out,
		outMu:  h.outMu,
		level:  h.level,
		attrs:  h.attrs,
		groups: next,
	}
}
