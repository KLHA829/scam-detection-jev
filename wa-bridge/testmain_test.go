package main

import (
	"fmt"
	"os"
	"testing"
)

func TestMain(m *testing.M) {
	if bridgeSQLiteSynchronous != "FULL" {
		fmt.Fprintf(os.Stderr, "expected production bridgeSQLiteSynchronous=FULL, got %q\n", bridgeSQLiteSynchronous)
		os.Exit(1)
	}
	bridgeSQLiteSynchronous = "OFF"
	os.Exit(m.Run())
}
