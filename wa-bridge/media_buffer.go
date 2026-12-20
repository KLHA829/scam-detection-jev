package main

import (
	"errors"
	"io"
	"os"
	"time"

	"go.mau.fi/whatsmeow"
)

// DownloadToFile verifies and decrypts in place. Limit actual bytes written,
// not just the declared file length, without creating a temporary file.
type mediaBuffer struct {
	data []byte
	pos  int64
}

var _ whatsmeow.File = (*mediaBuffer)(nil)

func (m *mediaBuffer) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 {
		return 0, os.ErrInvalid
	}
	if off >= int64(len(m.data)) {
		return 0, io.EOF
	}
	n := copy(p, m.data[off:])
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

func (m *mediaBuffer) Read(p []byte) (int, error) {
	n, err := m.ReadAt(p, m.pos)
	m.pos += int64(n)
	return n, err
}

func (m *mediaBuffer) WriteAt(p []byte, off int64) (int, error) {
	if off < 0 || off > int64(len(m.data)) || int64(len(p)) > int64(cap(m.data))-off {
		return 0, errors.New("media write exceeds bounds")
	}
	m.data = m.data[:max(len(m.data), int(off)+len(p))]
	return copy(m.data[off:], p), nil
}

func (m *mediaBuffer) Write(p []byte) (int, error) {
	n, err := m.WriteAt(p, m.pos)
	m.pos += int64(n)
	return n, err
}

func (m *mediaBuffer) Seek(off int64, whence int) (int64, error) {
	switch whence {
	case io.SeekStart:
	case io.SeekCurrent:
		off += m.pos
	case io.SeekEnd:
		off += int64(len(m.data))
	default:
		return 0, os.ErrInvalid
	}
	if off < 0 || off > int64(len(m.data)) {
		return 0, os.ErrInvalid
	}
	m.pos = off
	return off, nil
}

func (m *mediaBuffer) Truncate(n int64) error {
	if n < 0 || n > int64(len(m.data)) {
		return os.ErrInvalid
	}
	m.data = m.data[:n]
	return nil
}

func (m *mediaBuffer) Stat() (os.FileInfo, error) { return mediaSize(len(m.data)), nil }

type mediaSize int64

func (s mediaSize) Size() int64      { return int64(s) }
func (mediaSize) Name() string       { return "image" }
func (mediaSize) Mode() os.FileMode  { return 0600 }
func (mediaSize) ModTime() time.Time { return time.Time{} }
func (mediaSize) IsDir() bool        { return false }
func (mediaSize) Sys() any           { return nil }
