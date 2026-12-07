package launch

import (
	"fmt"
	"net/url"
	"strings"
	"sync"
)

const (
	TokenLinePrefix = "dsh web: "
	maskedValue     = "***"
	maskValueStops  = " \t\r\n&#),;>"
)

func ParseTokenURL(line string) (string, bool) {
	rest, ok := strings.CutPrefix(line, TokenLinePrefix)
	if !ok || rest == "" {
		return "", false
	}
	if end := strings.IndexAny(rest, " \t\r\n"); end >= 0 {
		rest = rest[:end]
	}
	if !strings.HasPrefix(rest, "http://") && !strings.HasPrefix(rest, "https://") {
		return "", false
	}
	return rest, true
}

type TokenURLCollector struct {
	mu  sync.Mutex
	url string
}

func (c *TokenURLCollector) Reset()      { c.mu.Lock(); c.url = ""; c.mu.Unlock() }
func (c *TokenURLCollector) URL() string { c.mu.Lock(); defer c.mu.Unlock(); return c.url }
func (c *TokenURLCollector) Observe(line string) {
	if parsed, ok := ParseTokenURL(line); ok {
		c.mu.Lock()
		c.url = parsed
		c.mu.Unlock()
	}
}

func MaskText(line string) string {
	const key = "token="
	if !strings.Contains(line, key) {
		return line
	}
	var b strings.Builder
	for {
		i := strings.Index(line, key)
		if i < 0 {
			b.WriteString(line)
			return b.String()
		}
		b.WriteString(line[:i+len(key)])
		line = line[i+len(key):]
		end := strings.IndexAny(line, maskValueStops)
		if end < 0 {
			end = len(line)
		}
		if end > 0 {
			b.WriteString(maskedValue)
		}
		line = line[end:]
	}
}

func Origin(rawURL string) (string, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return "", fmt.Errorf("cannot read the origin of %s: %w", MaskText(rawURL), err)
	}
	if parsed.Scheme == "" || parsed.Host == "" {
		return "", fmt.Errorf("cannot read the origin of %s", MaskText(rawURL))
	}
	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host), nil
}
