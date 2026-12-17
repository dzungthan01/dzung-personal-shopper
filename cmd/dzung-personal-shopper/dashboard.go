package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/dzungthan01/dzung-personal-shopper/internal/dashboard"
	"github.com/dzungthan01/dzung-personal-shopper/internal/detect"
	"github.com/dzungthan01/dzung-personal-shopper/internal/httpserver"
	"github.com/dzungthan01/dzung-personal-shopper/internal/mcpserver"
	"github.com/dzungthan01/dzung-personal-shopper/internal/source"
	"github.com/dzungthan01/dzung-personal-shopper/internal/source/manual"
	"github.com/dzungthan01/dzung-personal-shopper/internal/source/shopify"
	"github.com/dzungthan01/dzung-personal-shopper/internal/store"
)

func runDashboard(args []string, logger *slog.Logger) error {
	flagSet := flag.NewFlagSet("dashboard", flag.ContinueOnError)
	address := flagSet.String("addr", "127.0.0.1:8765", "loopback address to serve the dashboard on")
	databasePath := flagSet.String("db", "", "database file (default: XDG data dir)")
	demo := flagSet.Bool("demo", false, "serve a seeded throwaway database instead of yours")
	userAgent := flagSet.String("user-agent", "", "User-Agent sent to stores")
	if err := flagSet.Parse(args); err != nil {
		return err
	}

	host, _, err := net.SplitHostPort(*address)
	if err != nil {
		return fmt.Errorf("dashboard: --addr %q: %w", *address, err)
	}
	// The dashboard can change the wishlist and has no login, so it never leaves this machine.
	if !dashboard.IsLoopbackHost(host) {
		return fmt.Errorf("dashboard: --addr must be a loopback address such as 127.0.0.1:8765, not %q", *address)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	path, err := dashboardDatabasePath(*databasePath, *demo)
	if err != nil {
		return err
	}
	if *demo {
		defer os.RemoveAll(filepath.Dir(path))
	}
	database, err := store.Open(path)
	if err != nil {
		return err
	}
	defer database.Close()

	var shopifySource source.Source = shopify.New(nil, *userAgent)
	if *demo {
		if err := dashboard.Seed(ctx, database, time.Now().UTC()); err != nil {
			return fmt.Errorf("dashboard: seed demo data: %w", err)
		}
		shopifySource = dashboard.NewDemoSource(shopifySource)
	}

	session, err := connectInProcess(ctx, mcpserver.Dependencies{
		Detector: detect.New(nil, *userAgent),
		Store:    database,
		Sources:  source.NewRegistry(shopifySource, manual.New()),
	})
	if err != nil {
		return fmt.Errorf("dashboard: %w", err)
	}
	defer session.Close()

	handler, err := dashboard.Handler(dashboard.Config{
		Session: session, Store: database, DatabasePath: path,
		Version: version, Demo: *demo, Logger: logger,
	})
	if err != nil {
		return fmt.Errorf("dashboard: %w", err)
	}

	listener, err := net.Listen("tcp", *address)
	if err != nil {
		return fmt.Errorf("dashboard: %w", err)
	}
	logger.Info("dashboard serving", "url", "http://"+listener.Addr().String(), "database", path, "demo", *demo)
	fmt.Fprintf(os.Stderr, "dashboard: open http://%s\n", listener.Addr().String())

	server := httpserver.NewServer(httpserver.LogRequests(logger, handler))
	if err := httpserver.Serve(ctx, server, listener); err != nil {
		return fmt.Errorf("dashboard: %w", err)
	}
	return nil
}

// dashboardDatabasePath puts a demo database in a fresh temporary directory,
// so --demo can never write to the real wishlist.
func dashboardDatabasePath(override string, demo bool) (string, error) {
	if !demo {
		return resolveDatabasePath(override)
	}
	if override != "" {
		return "", fmt.Errorf("dashboard: --demo uses its own temporary database; drop --db")
	}
	directory, err := os.MkdirTemp("", "shopper-demo-")
	if err != nil {
		return "", fmt.Errorf("dashboard: %w", err)
	}
	return filepath.Join(directory, "shopper.db"), nil
}

// connectInProcess runs the MCP server and a client in this process, joined by
// an in-memory transport: the same tool path Claude takes, minus the pipe.
func connectInProcess(ctx context.Context, dependencies mcpserver.Dependencies) (*mcp.ClientSession, error) {
	server := mcpserver.New(version, dependencies)
	clientTransport, serverTransport := mcp.NewInMemoryTransports()
	if _, err := server.Connect(ctx, serverTransport, nil); err != nil {
		return nil, fmt.Errorf("start mcp server: %w", err)
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "dashboard", Version: version}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		return nil, fmt.Errorf("connect mcp client: %w", err)
	}
	return session, nil
}
