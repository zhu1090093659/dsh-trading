// Package automation is this shell's client of the mygo automation plugin.
package automation

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"sync"
	"time"
)

const (
	Env                = "MYGO_AUTOMATION"
	CodeParse          = "parse_error"
	CodeInvalidRequest = "invalid_request"
	CodeUnknownMethod  = "unknown_method"
	CodeNoWindow       = "no_window"
	CodeNoElement      = "no_element"
	CodeUnsupported    = "unsupported"
	CodeTimeout        = "timeout"
	CodeFailed         = "failed"
)

type (
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	Rect struct {
		X      float64 `json:"x"`
		Y      float64 `json:"y"`
		Width  float64 `json:"width"`
		Height float64 `json:"height"`
	}
	Window struct {
		ID            int    `json:"id"`
		Title         string `json:"title"`
		Kind          string `json:"kind"`
		URL           string `json:"url,omitempty"`
		Bounds        Rect   `json:"bounds"`
		ContentBounds Rect   `json:"contentBounds"`
		Focused       bool   `json:"focused"`
		Visible       bool   `json:"visible"`
	}
	Capture struct {
		PNG           []byte
		Width, Height int
	}
	Client struct {
		conn   net.Conn
		reader *bufio.Reader
		mu     sync.Mutex
		next   int
	}
	windowParams struct {
		Window int `json:"window"`
	}
)

func (e *Error) Error() string { return e.Code + ": " + e.Message }
func (c *Client) Close() error { return c.conn.Close() }
func Is(err error, code string) bool {
	var failure *Error
	return errors.As(err, &failure) && failure.Code == code
}

func Dial(socket string) (*Client, error) {
	conn, err := net.DialTimeout("unix", socket, 5*time.Second)
	if err != nil {
		return nil, fmt.Errorf("cannot open the automation socket %s: %w", socket, err)
	}
	return &Client{conn: conn, reader: bufio.NewReaderSize(conn, 64<<10)}, nil
}

func (c *Client) Call(method string, params any) (json.RawMessage, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.next++
	id := c.next
	line, err := json.Marshal(struct {
		ID     int    `json:"id"`
		Method string `json:"method"`
		Params any    `json:"params,omitempty"`
	}{id, method, params})
	if err != nil {
		return nil, err
	}
	if _, err := c.conn.Write(append(line, '\n')); err != nil {
		return nil, fmt.Errorf("writing request %d (%s): %w", id, method, err)
	}
	answer, err := c.reader.ReadBytes('\n')
	if err != nil {
		return nil, fmt.Errorf("reading the answer to request %d (%s): %w", id, method, err)
	}
	var got struct {
		ID     int             `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  *Error          `json:"error"`
	}
	if err := json.Unmarshal(answer, &got); err != nil {
		return nil, fmt.Errorf("the answer to request %d (%s) is not JSON: %w", id, method, err)
	}
	if got.Error != nil {
		return nil, got.Error
	}
	if got.ID != id {
		return nil, fmt.Errorf("the answer to request %d (%s) carries id %d", id, method, got.ID)
	}
	return got.Result, nil
}

func callInto[T any](c *Client, method string, params any, label string) (T, error) {
	var out T
	raw, err := c.Call(method, params)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, fmt.Errorf("reading %s: %w", label, err)
	}
	return out, nil
}

func (c *Client) Windows() ([]Window, error) {
	res, err := callInto[struct {
		Windows []Window `json:"windows"`
	}](c, "windows", nil, "the window list")
	return res.Windows, err
}

func (c *Client) Eval(window int, script string) (json.RawMessage, error) {
	res, err := callInto[struct {
		Value json.RawMessage `json:"value"`
	}](c, "eval", map[string]any{"window": window, "script": script}, "the eval result")
	if err != nil {
		return nil, err
	}
	if len(res.Value) == 0 {
		return nil, errors.New("the app answered an eval without a value")
	}
	return res.Value, nil
}

func (c *Client) Tree(window int) (json.RawMessage, error) {
	return c.Call("tree", windowParams{Window: window})
}

func (c *Client) Capture(window int) (Capture, error) {
	res, err := callInto[struct {
		PNG    []byte `json:"png"`
		Width  int    `json:"width"`
		Height int    `json:"height"`
	}](c, "capture", windowParams{Window: window}, "the capture")
	if err != nil {
		return Capture{}, err
	}
	if len(res.PNG) == 0 {
		return Capture{}, errors.New("the app answered a capture without a PNG")
	}
	return Capture{PNG: res.PNG, Width: res.Width, Height: res.Height}, nil
}

func (c *Client) Idle(window int, timeout time.Duration) error {
	_, err := c.Call("idle", map[string]any{"window": window, "timeout": int(timeout / time.Millisecond)})
	return err
}
