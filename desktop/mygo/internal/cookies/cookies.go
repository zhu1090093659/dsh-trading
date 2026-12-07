// Package cookies prunes stale dsh-auth-* cookies before loading a fresh host origin.
package cookies

import "strings"

const AuthPrefix = "dsh-auth-"

type Cookie struct{ Name, Domain, Path string }

type Store interface {
	List(url string) ([]Cookie, error)
	Delete(c Cookie) error
}

type Result struct {
	Before, Pruned int
	Err            error
}

func IsAuthCookie(name string) bool { return strings.HasPrefix(name, AuthPrefix) }

func Prune(store Store, url string) Result {
	jar, err := store.List(url)
	if err != nil {
		return Result{Err: err}
	}
	res := Result{Before: len(jar)}
	for _, c := range jar {
		if !IsAuthCookie(c.Name) {
			continue
		}
		if err := store.Delete(c); err != nil {
			if res.Err == nil {
				res.Err = err
			}
			continue
		}
		res.Pruned++
	}
	return res
}

func Count(store Store, url string) (int, error) {
	jar, err := store.List(url)
	return len(jar), err
}
