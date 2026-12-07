// Package renderer formats page console messages for the host log.
package renderer

import (
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	LineMax       = 500
	SourceMax     = 120
	Truncation    = " ...[truncated]"
	sourceReserve = 20
	MaxMessage    = 2000
)

var newlines = regexp.MustCompile("[ \t]*\r?\n[ \t]*")

type Entry struct {
	Level, Message, Source string
	Line                   int
}

func Line(entry Entry) string {
	var level string
	switch strings.ToLower(strings.TrimSpace(entry.Level)) {
	case "warning", "warn":
		level = "warning"
	case "error":
		level = "error"
	default:
		return ""
	}
	head := "[renderer] " + level
	if src := shortenSource(entry.Source); src != "" {
		head += " " + src
		if entry.Line > 0 {
			head += ":" + strconv.Itoa(entry.Line)
		}
	}
	msg := newlines.ReplaceAllString(entry.Message, " ")
	budget := max(LineMax-len(head)-1-len(Truncation), 0)
	rendered := head + " " + truncate(msg, budget, Truncation)
	if len(rendered) > LineMax {
		rendered = truncate(rendered, LineMax-len(Truncation), "") + Truncation
	}
	return rendered
}

func ProcessGoneLine(reason string) string { return "[renderer] render process gone: reason=" + reason }

func shortenSource(source string) string {
	if len(source) <= SourceMax {
		return source
	}
	head := truncate(source, SourceMax-sourceReserve, "")
	return head + "…(+" + strconv.Itoa(len(source)-len(head)) + "ch)"
}

func truncate(text string, limit int, suffix string) string {
	if limit <= 0 {
		return suffix
	}
	if len(text) <= limit {
		return text
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut] + suffix
}
