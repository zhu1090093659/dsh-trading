// Package hostwait waits for the tokenized GUI URL a booting host prints.
package hostwait

import (
	"errors"
	"time"

	"github.com/dshtrading/desktop-mygo/internal/launch"
)

const PollInterval = 50 * time.Millisecond

type URLWaiter struct{ launch.TokenURLCollector }

func (w *URLWaiter) Wait(exited <-chan struct{}, timeout time.Duration) (string, error) {
	expired := time.NewTimer(timeout)
	defer expired.Stop()
	ticker := time.NewTicker(PollInterval)
	defer ticker.Stop()
	for {
		if u := w.URL(); u != "" {
			return u, nil
		}
		select {
		case <-exited:
			return "", errors.New("the dsh host exited before it printed its tokenized GUI URL")
		case <-expired.C:
			return "", errors.New("timed out after " + timeout.String() + " waiting for the host to print its tokenized GUI URL")
		case <-ticker.C:
		}
	}
}
