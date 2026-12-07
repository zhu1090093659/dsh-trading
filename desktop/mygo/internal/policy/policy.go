// Package policy decides what the shell's window may load and open.
package policy

import (
	"net/url"
	"strings"
)

type Decision struct {
	Allow    bool
	External string
}

func Navigation(rawURL string) Decision {
	if IsLoopback(rawURL) || IsFile(rawURL) {
		return Decision{Allow: true}
	}
	if IsHTTP(rawURL) {
		return Decision{External: rawURL}
	}
	return Decision{}
}

func WindowOpen(rawURL string) Decision {
	if IsHTTP(rawURL) && !IsLoopback(rawURL) {
		return Decision{External: rawURL}
	}
	return Decision{}
}

func PermissionAllowed([]string) bool { return false }

func IsLoopback(rawURL string) bool {
	p, ok := parse(rawURL)
	if !ok || !isHTTP(p) {
		return false
	}
	h := strings.ToLower(p.Hostname())
	return h == "127.0.0.1" || h == "localhost"
}

func IsHTTP(rawURL string) bool { p, ok := parse(rawURL); return ok && isHTTP(p) }
func IsFile(rawURL string) bool {
	p, ok := parse(rawURL)
	return ok && strings.EqualFold(p.Scheme, "file")
}

func parse(rawURL string) (*url.URL, bool) {
	p, err := url.Parse(strings.TrimSpace(rawURL))
	return p, err == nil && p.Scheme != ""
}

func isHTTP(p *url.URL) bool {
	s := strings.ToLower(p.Scheme)
	return s == "http" || s == "https"
}
