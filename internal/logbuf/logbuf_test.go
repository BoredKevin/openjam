package logbuf

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
)

func TestBufferRingOverflow(t *testing.T) {
	b := NewBuffer(3)
	b.Add(Entry{Message: "one"})
	b.Add(Entry{Message: "two"})
	if got := b.Entries(); len(got) != 2 || got[0].Message != "one" || got[1].Message != "two" {
		t.Fatalf("unexpected entries before full: %+v", got)
	}
	b.Add(Entry{Message: "three"})
	b.Add(Entry{Message: "four"})
	got := b.Entries()
	if len(got) != 3 {
		t.Fatalf("expected 3 entries, got %d", len(got))
	}
	want := []string{"two", "three", "four"}
	for i, w := range want {
		if got[i].Message != w {
			t.Fatalf("entry[%d] = %q, want %q", i, got[i].Message, w)
		}
	}
}

func TestHandlerCapturesAndTees(t *testing.T) {
	var out bytes.Buffer
	buf := NewBuffer(10)
	logger := slog.New(NewHandler(buf, &out, slog.LevelInfo))
	logger.Debug("ignored")
	logger.Info("room started", "code", "482915")

	entries := buf.Entries()
	if len(entries) != 1 {
		t.Fatalf("expected 1 entry, got %d", len(entries))
	}
	if entries[0].Level != "INFO" || !strings.Contains(entries[0].Message, "code=482915") {
		t.Fatalf("unexpected entry: %+v", entries[0])
	}
	if !strings.Contains(out.String(), "room started code=482915") {
		t.Fatalf("expected tee output, got %q", out.String())
	}
}
