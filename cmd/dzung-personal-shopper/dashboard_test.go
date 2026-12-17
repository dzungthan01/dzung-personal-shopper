package main

import (
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestDashboardRefusesNonLoopbackAddress(t *testing.T) {
	err := runDashboard([]string{"--addr", "0.0.0.0:8765", "--db", filepath.Join(t.TempDir(), "test.db")}, discardLogger)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "loopback")
}

func TestDashboardDemoRefusesDatabaseFlag(t *testing.T) {
	err := runDashboard([]string{"--demo", "--addr", "127.0.0.1:0", "--db", filepath.Join(t.TempDir(), "real.db")}, discardLogger)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "--demo uses its own temporary database")
}
