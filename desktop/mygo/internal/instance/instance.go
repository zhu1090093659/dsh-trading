// Package instance keeps one shell per machine via an exclusive file lock and handover socket.
package instance

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"
)

var (
	ErrRunning  = errors.New("instance: another instance is already running")
	errLockHeld = errors.New("instance: the lock is held by another process")
)

const notifyTimeout = 2 * time.Second

type Lock struct {
	file     *os.File
	socket   string
	listener net.Listener
	unlock   func() error
	release  sync.Once
}

func Acquire(lockPath string, onSecondLaunch func()) (*Lock, error) {
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o755); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	unlock, err := lockFile(file)
	if err != nil {
		_ = file.Close()
		if errors.Is(err, errLockHeld) {
			notify(socketPath(lockPath))
			return nil, ErrRunning
		}
		return nil, err
	}
	socket := socketPath(lockPath)
	_ = os.Remove(socket)
	listener, err := handoverListener(socket)
	if err != nil {
		if unlock != nil {
			_ = unlock()
		}
		_ = file.Close()
		return nil, err
	}
	lock := &Lock{file: file, socket: socket, listener: listener, unlock: unlock}
	if listener != nil {
		go lock.accept(onSecondLaunch)
	}
	return lock, nil
}

func (l *Lock) accept(onSecondLaunch func()) {
	for {
		conn, err := l.listener.Accept()
		if err != nil {
			return
		}
		_, _ = conn.Write([]byte("focus\n"))
		_ = conn.Close()
		if onSecondLaunch != nil {
			onSecondLaunch()
		}
	}
}

func (l *Lock) Release() {
	l.release.Do(func() {
		if l.listener != nil {
			_ = l.listener.Close()
		}
		_ = os.Remove(l.socket)
		if l.unlock != nil {
			_ = l.unlock()
		}
		_ = l.file.Close()
	})
}

func notify(socket string) {
	conn, err := net.DialTimeout("unix", socket, notifyTimeout)
	if err != nil {
		return
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(notifyTimeout))
	_, _ = conn.Write([]byte("focus\n"))
	_, _ = conn.Read(make([]byte, 8))
}

func socketPath(lockPath string) string {
	if p := lockPath + ".sock"; len(p) <= maxUnixSocketPath {
		return p
	}
	sum := sha256.Sum256([]byte(lockPath))
	return filepath.Join(os.TempDir(), "dsh-mygo-"+hex.EncodeToString(sum[:4])+".sock")
}
